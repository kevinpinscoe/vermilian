# Changelog

All notable changes to Vermilian are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Markdown import preview: Add referenced projects to workspace** (VERM-148, parent VERM-133;
  builds on VERM-147). Each group in the preview lists the projects of its verified tickets with
  their name, key, ticket count and whether the workspace already has them; tickets whose project
  cannot be verified are listed as warnings and cannot be selected. The option is off for an
  existing workspace; turned on, every project the workspace lacks is selected and each can be
  deselected on its own, and the preview counts the projects to add. It is offered only where
  workspaces are stored on this computer: under legacy or per-workspace storage it is shown
  disabled with the reason and the import is unchanged. A new workspace is refused with its
  reason, because a workspace cannot yet be created on a machine-local computer. An import with
  projects that did not finish is shown in the preview as not complete, blocks another Apply, and
  offers Complete, Discard and Leave unresolved, each only when its prerequisites verify; a
  partial Apply is reported as not complete with what was applied.
- **Markdown import: Apply with projects** (VERM-147, parent VERM-133; builds on VERM-145 and
  VERM-146). The import's Apply accepts, per existing destination, the referenced projects
  selected in the preview, and adds the ones the workspace lacks. Each selected project is checked
  again just before Apply against the tracker's answer for the file's tickets (never a key
  prefix), and a group whose project no longer verifies goes back to the preview with nothing
  written. A group that adds projects writes its Runway rows and its projects as one coordinated
  local operation (`local.import-association`) with a journal record, a workspace lock and
  recovery: an interrupted Apply is found at the next start, never shown as complete, and Kevin
  chooses Complete, Discard (which removes only what that Apply added) or Leave unresolved. Runway
  order, the append-only Add, Replace and duplicate prevention are unchanged; a projects-only
  repeat import works; no association is ever removed; associating a project puts none of its
  other tickets on the Runway. When one group does not complete, the result names what was
  applied, the group that stopped and its operation. Available only where workspaces are stored on
  this computer; elsewhere a selection is refused and the import is exactly as before. The
  preview's project controls are VERM-148. No atomicity across stores is claimed.
- **Runway Markdown export engine** (VERM-278, parent VERM-269). A workspace's whole Runway can
  be written as a Markdown schedule that the Runway Markdown importer reads back as the same
  rows: sections at every depth, tickets as links on the workspace's own tracker (YouTrack
  `/issue/`, Jira `/browse/`), and notes verbatim and in position. Read-only and offline: it reads
  the Runway under the application write gate, is refused while an unfinished operation holds
  the workspace, and calls no tracker. Only the rows, the workspace name and the tracker's public
  base URL go into the file, and a secret-shaped result is withheld. Tracker priority, tracker
  dependencies and project associations are not Runway data and are named as omitted. The
  *Export Markdown…* action that uses it is VERM-279.
- **Export Markdown…** (VERM-279, parent VERM-269), beside *Import from Markdown…* in the Runway
  view: the workspace's whole Runway, whatever filter is active, saved through the native Save As
  (`<workspace>-runway-YYYYMMDD-HHMMSS.md`, replacement confirmed) and written through a temporary
  file and a rename, so a failed write leaves any existing file intact. The result shows the path,
  the ticket, section and note counts and the field kinds the format leaves out; cancelling writes
  nothing. Summaries the Runway view has already read go into the file; nothing is fetched for it.
  - A ticket stored by its YouTrack internal ID is written as a marked link and imports as the same
    ticket under the same ID. Without a known server address it is written as its stored ID and named.
  - Note text comes back exactly, leading tabs included; only carriage returns become line feeds,
    and the result names the note.
  - It works under per-workspace storage while the configuration articles cannot be read: from the
    last reading this session, or, after a start without one, for the workspace last shown on this
    computer, with tickets as keys. Nothing new is stored.
  - When `.md` is added to the name typed, replacing a file of that final name is confirmed too.
- **Runway Markdown grammar: two backward-compatible additions** (VERM-278, authorized by Kevin
  on 2026-12-17) so every stored row has a written form: `#######` (seven `#`) is a section at
  depth 4, and a fenced block with the info string `vermilian-note` (optionally `depth=N`, 0–4)
  is one note holding exactly its lines, never read as a ticket, heading or list. VERM-279 adds a
  ticket link marked with the title `vermilian-id`, for a YouTrack internal ID. Every other
  Markdown file imports exactly as before.
- **File ▸ Backup…: Vermilian's local application state in one ZIP** (VERM-271, VERM-270).
  A new File menu (the Edit, View and Window menus are unchanged) saves a timestamped
  `vermilian-backup-YYYYMMDD-HHMMSS.zip` through the native Save As dialog. It holds both SQLite
  databases, copied with the existing online-backup functions and verified (`integrity_check`,
  journal read-back, Runway snapshot checks), the settings and workspace files on a fixed
  allowlist, and a `manifest.json` with every file's SHA-256. Credential secrets are never
  included. Before workspaces move to this computer, the manifest and the success message say
  that workspace configuration held in YouTrack is not in the backup. The ZIP is written to a
  temporary file, read back and checked, then renamed into place, so a failure or Cancel leaves
  no partial file and never damages an existing one. Works with a broken tracker connection.
  New dependency: `fflate` 0.8.4 (pure JavaScript, no dependencies, no install scripts).
- **Rename a workspace** (VERM-283). Manage workspaces has a *Rename* action for each workspace
  (clicking the name still works too). Only the display name changes: the workspace keeps its
  ID, projects, Runway and its order, tracker connection, credential references and other
  settings. The new name shows straight away in the rail, the switcher, Manage workspaces,
  Stand-up and the Runway heading, and is saved through the existing workspace write path of
  each storage mode (per-workspace articles, machine-local in the application write gate, or the
  legacy shared layout). An empty or whitespace-only name, or one another workspace already
  has (ignoring case and surrounding spaces), is refused with a message, and nothing is saved;
  the main process checks again before writing. Covered by `e2e/workspace-rename.spec.ts`,
  including a relaunch.

- **File ▸ Restore…: put back a Backup… ZIP** (VERM-272, VERM-270). Choose a backup in the native
  file dialog; Vermilian validates it first. From the ZIP's directory alone, before anything is
  decompressed: no more entries than a backup holds, plain known file names (no path traversal,
  absolute names, folders or links), no duplicate names even after case and Unicode
  normalization, and each declared size and their total within fixed limits. Each file is then
  decompressed with a hard stop at its declared size, and every checksum must match; both
  databases pass `integrity_check` and none is newer than this build; and the minimum-build
  guards (VERM-249) apply. The backup's workspace storage mode must be this computer's: a restore
  never moves a computer between legacy, per-workspace and machine-local storage, and never
  writes `workspace-storage.json` (ADR-0015). No unfinished operation may hold a workspace lock,
  and the state database's own restore preview (VERM-175) must pass, so a held or uncertain
  worklog still refuses. The confirmation names the backup's time, app version and storage mode
  and what will be replaced. The confirmed restore then holds one exclusive turn of the
  application write gate, and the settings files and state database queue that some saves reach
  without it, for its whole apply, any put-back and its result message, so no other write lands
  between its steps. When it ends in a restart they stay held until the app exits: a queued or
  background save from before the restore is dropped, never written over the restored data. Inside that turn, before anything changes, everything it
  described is checked again (no timer or unsaved edit, the backup file, its extracted copy,
  this computer's settings files, the locks); any change refuses with nothing changed. The restore then goes through the existing paths: the state
  database restore (keeps a pre-recovery backup), the Runway snapshot import (keeps its
  pre-import backup), and atomic replacement of each settings file (checked unchanged, kept first
  as `<file>.pre-restore-…`). If a step fails, including after its replacement already
  happened, what was changed is put back from the kept copies and verified, and the message lists
  what was applied, what was put back, anything that could not be put back or verified, and where
  the kept copies are. Vermilian then restarts on the restored data; an AppImage is started again by
  its own file, with the same command line. One Backup… or Restore… runs at a time; a second request is refused with a message. Refused while a timer runs or an edit is
  unsaved. Cancel, an invalid archive or a refusal changes nothing. Nothing is sent to a
  tracker. The Backup… message, the Restore… confirmation, the manifest, the README and the
  RUNBOOK all carry the same warning: the encrypted credential store and separate secret files
  are excluded; configuration may contain sensitive information, including secrets embedded in
  credential-source commands; backups are unencrypted; keep backups private and restore only
  archives you trust.

- **Move workspaces to this computer: apply, commit point and crash recovery** (VERM-252,
  ADR-0015 D8 step 5 and D13, I4b). After the preview, *Move selected workspaces…* asks for
  confirmation, then applies the selection from the saved migration source, never from a second
  YouTrack read, as one coordinated local operation in the application write gate:
  - the selected workspaces are written in the hidden, locked `migrating` state with their IDs,
    memberships, dismissals and unknown fields, and verified against the source;
  - the commit point is the atomic replacement of `workspace-storage.json` (schema 2,
    `machine-local`, the minimum build and the operation ID);
  - one state transaction then flips them to `ready`, quarantines invalid documents, raises the
    state database's minimum build, completes the operation and releases its locks.
  - A crash before the commit point leaves the computer in its old mode; the next start shows a
    recovery banner with Complete, Discard and Leave unresolved, offered only when their evidence
    verifies. Complete also checks the move's preflight again, in the write gate, before it
    crosses the commit point: no running timer or held or uncertain worklog, no other unfinished
    operation (the move's own excepted), `workspace-storage.json` unchanged, and an active
    workspace the move brings. A refusal says what to do and keeps the journal, locks, source and
    data. A crash after it is verified against the source and finished, never replayed; if
    verification fails only Leave unresolved is offered and the moved workspaces stay locked.
  - No YouTrack article is read by the move or afterwards (except a later explicit import), and
    none is ever written.
  - Coordinated local operations are now enabled (`writeGateEnforced`): every local write path
    checks workspace locks in the write gate (VERM-247).
- **Move workspaces to this computer: preflight, migration source and preview** (VERM-251,
  ADR-0015 D8 steps 1–4, I4a). Settings ▸ Workspace storage ▸ *Preview moving workspaces to this
  computer*:
  - The preflight refuses, changing nothing, while a timer worklog is held or uncertain, the state
    database is not healthy or has unfinished operations, the configuration YouTrack cannot be read,
    or the storage file is unreadable.
  - The migration source, `migration-sources/migration-source-<installation>-<UTC>/`, is written in
    one turn of the application write gate. It holds every configuration article as read, plus
    `app-config.json`, `workspace-storage.json`, `active-workspace.json`, the legacy
    `workspace-config.json` cache, and verified copies of both databases.
    - It is private (directory 0700, files 0600).
    - A manifest records each file's SHA-256, size, mode and modification time, and records a file
      that does not exist as absent. The manifest is sealed by its own SHA-256.
    - The source is flushed, renamed into place and then verified by reading it back: checksums,
      recorded absences, database integrity, and no unexpected files.
    - Credential stores are never copied.
  - The preview is built from that source, not a second live read. It lists every workspace,
    selected, unselected and invalid. Each row shows:
    - its backend and connection;
    - its credential status, separate from the project count;
    - its Runway, Desk, dismissal and preference data on this computer;
    - why it is or is not pre-selected.
  - Workspaces using `jira-1` are marked with the manual binding they will need. The active
    workspace is always selected. An invalid or missing active workspace stops the move before
    anything is written, and the preview offers repair or a deliberate switch. Invalid workspaces
    cannot be selected.
  - Applying a selection is VERM-252; this build writes nothing but the migration source.

- **Rollback compatibility checks, build inventory and retirement procedure** (VERM-250, ADR-0015
  D10, R2). New scripts, run by Kevin and tested only on fixtures (`pnpm test:rollback`, also run by
  `pnpm test`):
  - `vermilian-inventory.sh` (read-only) lists every Vermilian build and every launcher on a
    computer, with each build's version, commit, checksum, DATA_BUILD, compatibility and
    VERM-206/207 status.
  - `retire-builds.sh` moves incompatible builds into an archive outside launcher paths, keeping
    names, permissions and checksums; repoints `vermilian-stable` and the other launcher links;
    archives rollback scripts with incompatible targets; and then verifies the result with the
    inventory. It never deletes a build.
  - `fldw-rollback.sh` and `mac-preview.sh` refuse an app-only rollback below the data's
    `minimum_build` (or when it is unknown).
  - They allow a data-restoring rollback only when, in order: the backup verifies and matches the
    target; neither the current data nor the backup holds timer or worklog recovery state; and the
    worklogs submitted since the backup have been listed from the trackers and confirmed, with no
    unreachable tracker and no unmatched or uncertain worklog.
  - A restore never carries over a `workspace-config.json` cache rewritten by an incompatible build:
    it puts back the backup's verified copy and keeps the modified one as evidence.
  - Restoring local data never reverses a submitted worklog.
- **Minimum build for migrated data, and older-build direct-launch tests** (VERM-249, ADR-0015 D10,
  R1). `workspace-storage.json` schema 2 records `minimum_build`, and the state database (schema 4)
  records it in a `compatibility` row. A build below a recorded minimum refuses the data
  untouched, like a newer schema; an unreadable minimum is refused, never taken as none. A new
  harness, `pnpm test:older-builds`, launches the released v1.9.0 and v1.8.2 builds in Xvfb
  against an isolated migrated data folder. It shows they refuse configuration and Runway writes
  and leave all three files byte-identical. Their tracker writes are not stopped, as documented.
  The minimum is checked before any read-write connection, from a private copy that includes an
  uncheckpointed WAL, so an incompatible database and its side files are never changed. An unknown
  minimum fails closed: a schema-4 database whose record is missing, invalid or unreadable is
  preserved and not opened for writing, and Restore, Salvage and Start new refuse to replace it.
  They never lower the computer's minimum, and check it again at the point of replacement. The
  harness also compares the WAL, rollback journal, backup directories, file identity and both
  databases' logical contents, and runs each older build against an uncheckpointed state WAL.
- **Application write gate and workspace lock checks** (VERM-247, ADR-0015 D6, ADR-0014 §5). Every
  local write (Runway rows, sections and notes, the snapshot import, Markdown Apply, workspace
  settings, board settings, dismissals and the machine-local workspace store) goes through one
  in-process gate. A write to a workspace locked by an unfinished operation is refused with a
  message naming it, and a lock that cannot be read counts as held. On a machine-local computer,
  workspace edits, board settings and dismissals are now saved to the state database, each as one
  transaction with its revision incremented; deleting a workspace there is refused until coordinated
  operations arrive. State database recovery (Restore, Salvage, Start new) takes the gate before the
  database's own queue, so no write overlaps a database replacement, and gate ownership ends with
  each turn, so a delayed callback from a finished write repeats its lock checks.
- **Machine-local workspace reads** (VERM-246, ADR-0015 I3a). On a computer whose storage mode is
  machine-local, every workspace read (the rail, Settings, board settings, dismissals and the
  master-plan pointer) comes from the state database, and no configuration article is read.
  Importing, migrating and quarantined workspaces are never listed or activated. Configuration
  writes are refused until the local write paths land. Legacy and per-workspace storage are
  unchanged. No computer is machine-local until the migration is built.
- **Machine-local workspace store** (VERM-245, ADR-0015 D2–D4). Workspace configuration gets its own
  tables in the state database (schema v3): one validated document per workspace with a revision and
  a state (`ready`, `importing`, `migrating`, `quarantined`), its dismissals as rows, and a quarantine
  for invalid documents with secret-shaped values redacted. Workspace IDs are preserved as they are;
  project membership is non-exclusive. The database migrates after a verified pre-migration backup,
  and salvage validates every workspace row (invalid ones are quarantined, secrets redacted or left
  out). The salvage report accounts for every table the source schema expects, and calls the salvage
  incomplete when a table is missing or unreadable. Not yet used by the app (read paths, write paths
  and migration follow).
- **Recoverable coordinated local operations** (VERM-244, ADR-0015 D13). An operation that changes
  several local stores (the state database, the Runway database, a preferences file) records,
  before anything changes, its affected workspaces' locks and the before- and after-image of every
  item it may change (checksummed), then a verified Runway backup and the state boundary backup.
  Each step leaves its own evidence (a Runway step writes a marker in the same transaction). After an
  interruption nothing is replayed: Complete, Discard and Leave unresolved are offered only when
  their evidence verifies, compensation touches only items still holding the operation's own values,
  and Complete and Discard are themselves recoverable, including switching between them. Recovery
  actions run one at a time; a superseded one stops writing. Applied steps and the final state are
  checked against the actual data before the locks are released. A store error counts as a
  rejection only when its evidence shows nothing was written; otherwise the step is uncertain
  (even when the write is visible, and even for the last step), and the operation keeps its locks
  for Kevin's decision, also after a restart. A checksummed manifest of the images makes a missing record
  refuse recovery. Starting such an operation stays disabled until the write gate exists. The state
  database moves to schema v2 and the Runway database to schema v3, each after a verified
  pre-migration copy; older versions refuse both files rather than write to them.
- **Operation journal** (VERM-176, ADR-0014 §4–§6). The one journal for consequential operations
  (membership changes, coordinated imports, configuration writes, repairs), on the state database.
  Each operation gets a unique ID; its intent (every planned step, the base state and the intended
  change, with credentials refused) is committed with its workspace locks, then protected by a
  verified boundary backup before any remote write. If that backup fails, the operation does not
  start and nothing is sent. Each step is committed before its remote call and its outcome as soon as
  it is known, with further boundary backups every 25 steps or 60 seconds (measured and kept) and
  after the last step. Every transition is timestamped. At start-up, interrupted operations are
  listed and settled from their own records only; an operation whose outcome is not recorded becomes
  `applied-unverified`, and reconciliation against the tracker classifies it `state-verified` or
  `unresolved` (`original-state`, `conflict`, `unavailable`, `unobservable`), never `completed` or
  `failed`. Nothing is replayed: a repeat is a new operation, and for a non-idempotent kind
  (creation, comments, time logging) it needs acknowledgement that it may duplicate the effect.
  Each operation kind records whether it is idempotent and how its effect is recognized. A
  machine-readable `nothingSent` marks an operation the records show never sent anything. A database
  from another installation quarantines its unfinished operations. Callers can read a workspace's
  lock state and the unfinished operations, which report *unknown*, never *unlocked*, when they
  cannot be read. A fault-injection harness against the fake tracker demonstrates recovery from a
  kill at every step and from a restore after damage, with no repeated write.
- **State database with verified backups** (VERM-175, ADR-0014 §4–§7). Vermilian now keeps
  `vermilian-state.sqlite` in its data directory, beside the Runway database: diagnostic tables, the
  operation journal (every row with a SHA-256 checksum) and workspace locks, in WAL mode with
  `synchronous=FULL`, and this computer's installation ID in `vermilian-installation.json`. It is
  backed up to `state-backups/` daily at the first start of the day, before every migration and
  before any recovery action; a backup counts only once it is verified and durably published
  (synced, atomically renamed, directory synced where the platform allows). Retention is 14 days
  for daily and boundary backups and 90 days for pre-migration and pre-recovery ones; the oldest and
  newest verified backups holding an unfinished, failed or quarantined operation are never removed
  automatically, and retention re-verifies the live journal first and removes nothing if it fails. A
  damaged database is copied with its side files to `state-damaged/<UTC>/` and left in place, never
  deleted or recreated; journal-dependent operations then refuse to start, and local Runway edits
  are refused unless the workspace locks can still be read independently. The recovery code path
  (restore a backup the user selects after a preview, salvage, or start new, each confirmed; with
  cross-computer disaster recovery that quarantines another installation's unfinished operations)
  is in place; the Settings tab that presents it comes with Health and Consistency. A database
  written by a newer Vermilian is never replaced or changed by any recovery; a missing or empty
  database on a computer where it was created before is treated as lost data, never as a new
  installation; recovery runs exclusively and reports success only after the replacement is
  durable, reopened and verified; and backup protection is read from the backups themselves, so it
  survives restoring an older database. A backup directory that cannot be read never lets a missing
  database be treated as a first start.
- **One Vermilian process per data directory** (VERM-174, ADR-0014 §10). Launching Vermilian again
  on the same data directory, by any path to it (symbolic links, `..` and case variants included),
  now shows and focuses the window that is already open instead of starting a second process,
  including when both launches start at the same moment or the first is still starting. Ownership
  is an operating-system lock (an abstract socket on Linux, `O_EXLOCK` on macOS, a first-instance
  named pipe on Windows), keyed on the directory's file-system identity, taken before any database,
  timer recovery or write and held until the process exits; the operating system releases it
  however the process ends. An unresponsive instance is never terminated or taken over. A launch
  that cannot establish ownership exits with code 5 before initializing, and an unusable
  `--user-data-dir` never falls back to the default profile. Electron's single-instance
  lock is not used. Separate data directories (`--user-data-dir`) still run side by side. It is not
  a lock between computers. The CI-only SQLite self-test stays exempt, never writes into a data
  directory, and creates its result file exclusively, never over an existing file.
- **ADR-0014: local storage policy and the state database** (VERM-172, VERM-171). Each computer
  owns its data directory; live databases are never shared or file-synced, while finished exports
  and verified backups may be copied. A separate `vermilian-state.sqlite` will hold Health and
  Consistency diagnostics and one operation journal, with verified and durably published backups,
  boundary backups around consequential operations, approved retention, damage preservation and
  fail-closed behaviour; uncertain operations are classified, never replayed. The Runway snapshot
  contract is unchanged ("the whole Runway database"). Amended by ADR-0015. New specification
  `spec/features/health-and-consistency.md`, a Settings tab entry, a storage-policy cross-reference
  in the Runway specification, and a RUNBOOK section. While the state database or journal cannot be
  verified, Runway edits are allowed only when the workspace is independently shown to be unlocked,
  and locks are never bypassed. Restoring another computer's state backup is last-resort disaster
  recovery through an explicit-selection, previewed and verified restore. The RUNBOOK's
  `workspace-storage.json` deletion is limited to positively identified legacy installations.
  Documentation only: nothing is implemented yet.
- **ADR-0015: machine-local workspaces, the plan for v2.0.0** (VERM-243, VERM-234). Workspace
  configuration will move from shared YouTrack articles to machine-local storage and travel between
  computers only by explicit export and import, with a one-time, previewed migration per computer,
  recoverable multi-store operations, credential and tracker isolation, and rollback safeguards
  before the first migration. ADR-0011 and ADR-0013 are marked superseded in part, ADR-0012 amended;
  the RUNBOOK, requirements and specifications note the planned behaviour. Documentation only:
  nothing is implemented yet. The next major version is **v2.0.0**; personal previews are numbered
  `2.0.0-preview.N`.
- **Affected host filter on the Runway** (VERM-228). A YouTrack workspace's Runway has a
  searchable multi-select filter: *All hosts*, *No affected host* and the hosts the pinned
  Affected host field offers on the projects, read from the tracker rather than a fixed list and
  matched by value ID. It hides non-matching ticket rows only; headings, notes, order and Runway #
  are unchanged, and moving rows waits until *All hosts* is shown. Tickets whose Affected host is
  unavailable are hidden and counted, never treated as *No affected host*. An empty result offers
  **Reset filter**. Each workspace remembers its own selection on this computer. Filtering never
  writes to the tracker or the Runway. Jira workspaces have no filter.

- **Affected host column on the Runway** (VERM-227). A YouTrack workspace's Runway shows each
  ticket's Affected host, read-only: the value, *No affected host*, or *Unavailable* with the
  reason. The field is pinned per server by the identity YouTrack reports for it, so a rename
  keeps the column and Edit host is never shown in its place. An Affected host edit in the detail
  panel or on the board refreshes the column; the Runway order is unchanged. Jira workspaces show
  no column. The fake YouTrack's host values are now generic (`host-a`…).

- **Replace existing Runway** in **Import from Markdown…** (VERM-225). A group mapped to an
  existing workspace can now replace that workspace's Runway instead of adding to it; **Add to
  existing Runway** stays the default and is unchanged. The preview lists the tickets retained,
  added, removed and reordered and the sections and notes the Runway ends with, and offers
  **Export Runway snapshot…**. Apply makes the Runway exactly the file's rows in one transaction,
  keeping the rows it retains, after writing a recovery copy; **Restore earlier Runway…** puts the
  previous Runway back, and **Keep this Runway** dismisses the offer. Tracker issues, workspace
  projects and other workspaces are not touched.

- **Clear Runway…** (VERM-224).
  Clears the selected workspace's Runway after a confirmation that names the workspace and how
  many tickets, sections and notes it removes; the confirmation offers **Export Runway
  snapshot…**. An automatic recovery copy is written first, and **Restore cleared Runway** puts
  that workspace's rows, order, sections and notes back exactly. Other workspaces, the Jira Desk,
  dismissals and the tracker are not touched.

- **Mac local preview** (VERM-210). `pnpm make:preview` now also builds on macOS. VERM-195 Part 1
  removed the native build and the Node headers extraction from the macOS install, which was
  the condition for allowing it. `app/scripts/mac-preview.sh` builds `origin/main` on a Mac with
  an empty pnpm store and the side-effects cache off. It checks that no native build ran, that
  the package carries no node-tar and that the ZIP matches the app. It then backs up and
  verifies the local data and installs the preview beside the stable app as
  `~/Applications/Vermilian Preview.app`. It publishes nothing. Every command it prints for you
  to run, such as the data-restore command, uses the script's absolute path, so it works from
  any directory (VERM-212).

- **Shared project membership** (VERM-134). A project can now be in several workspaces at once,
  each with its own board settings and Runway. Turn it on in **Settings → Workspace storage**
  (per-workspace storage only); it backs up every workspace article and the storage marker first,
  and checks the backup reads back. Then **Add projects** adds a project to the workspace and keeps
  it in its others, unchecking removes it from that workspace only, and right-clicking a project
  in the rail lists the workspaces holding it, to add it to or remove it from each. Older
  Vermilian versions, on any computer, keep reading the configuration but stop saving changes to it
  until they are upgraded, so they cannot undo a shared membership. Turning it off is refused while
  any project is in more than one workspace, and names them.
  While it is off, the move warning in **Add projects** points to the setting.

- **Refresh buttons** (VERM-163) in All tasks, the Jira board, and the YouTrack and Jira ticket
  panels. Each reads the tracker again at once. Refreshing a ticket panel also updates the ticket's
  row or card on the board. If the read fails, what was loaded stays on screen with the reason.
- **Version 2 of the Work in ConTower handoff contract** (VERM-130), for resuming an ended session:
  a resume choice, and the `resumed`, `choose-session` and `session-unavailable` results, with
  fixtures. Version 1 messages are still accepted, and Vermilian still sends version 1 until the
  ticket panels can show the new results (VERM-131). An answer in a different version from the
  request is now reported as a bad response.
- **Resume from Work in ConTower** (VERM-131). Vermilian now sends version 2 of the handoff
  contract to a ConTower that accepts it, and version 1 to one that does not. On both ticket
  panels, a resumed session shows the host and lane. When several sessions can be resumed, a
  dialog lists each one with its times, host, directory and branch, with **Resume** on each and
  **Start fresh** beside them. When a session cannot be resumed, a dialog says what is missing and
  offers **Start fresh**. Cancel and Escape send nothing.
- **About Vermilian** (VERM-197). Click the version in the top bar, or in the Settings footer, to
  see the version, build channel (`stable`, `preview` or `development`), commit, build date and
  platform. **Copy build information** copies the same values as plain text, for coding-agent
  sessions and defect reports. The values are stamped in when the app is built and hold no
  usernames, hostnames or paths. Release builds say `stable` with the tagged commit; local
  preview builds (`pnpm make:preview`) say `preview`; any other build says `development` with
  commit `unknown`. On macOS the app menu's About shows the same channel, commit and date.

### Changed

- **Export Markdown… opens its Save dialog in `~/tmp`** (VERM-291), the home directory's `tmp`
  folder (`%USERPROFILE%\tmp` on Windows), when that is an existing folder; otherwise in Documents,
  as before. `~/tmp` is never created. The suggested file name, the replacement prompts and the
  exported file are unchanged, and the other Save and Open dialogs still start in Documents.

- **A new Jira workspace starts from your existing Jira connection** (VERM-215). Choosing
  **Jira** in the new-workspace form now fills in the site URL, account email and credential
  reference from the active workspace when it is a Jira workspace, otherwise from the first Jira
  workspace in the rail. With no Jira workspace yet, the site URL and email come from
  **Settings → Jira**. Before, all three started empty (the credential reference as `jira-1`)
  and had to be typed again for every Jira workspace. Anything already typed is kept, every field
  stays editable, and switching to YouTrack resets the credential reference to `youtrack-1`.
  Only the credential's name is copied, never a token.

- **macOS now ships a `.zip` of Vermilian.app instead of a `.dmg`** (VERM-195). Download
  `Vermilian-darwin-arm64-<version>.zip`, open it, and drag Vermilian.app to Applications. Homebrew
  users need do nothing: `brew upgrade --cask vermilian` switches over. A copy installed from a
  `.dmg` updates in place and keeps its settings, credentials and local data. The app is still
  unsigned, so the Gatekeeper workaround in the README is unchanged.

### Fixed

- **A deleted workspace leaves the workspace list at once** (VERM-282). Once a delete in Manage
  workspaces succeeds, the workspace is removed from the list, the switcher and the rail
  straight away, and the layout is read again even if switching away from it fails, so it is
  never left listed until a restart. On a computer whose workspaces are kept on this computer
  (machine-local storage), a delete goes through the delete operation, which this build refuses:
  the refusal is now shown in the confirmation panel and the workspace stays listed, instead of
  the workspace disappearing for a moment and coming back with a message about per-workspace
  storage. Covered by `e2e/workspace-delete-empty.spec.ts` in per-workspace, legacy and
  machine-local storage, including a relaunch.

- **A workspace whose YouTrack credential does not resolve is no longer shown as empty**
  (VERM-233). Under per-workspace storage, when the active workspace's credential reference did
  not resolve on this computer, its project list, searches and several board reads (Priority
  Desk, Daily Review, focus) answered with nothing, so the workspace looked as if it had no
  projects. Those reads now fail with a typed credential failure that names the reference, never
  its value, command or file path, and no other credential is tried. The connection banner, the
  rail, the Add projects picker, the Priority Desk and Settings say why, show where the reference
  reads its token on this computer, and offer to store a token when nothing configured outranks
  a stored one. A Jira workspace, which has no YouTrack projects, still shows none without a
  warning.

  Every project-list failure is now named for what it is: a reference that is missing here or
  names none, a configured source that failed, a rejected token (401), an account not permitted to
  list projects (403), no answer, or a tracker server error (5xx). A YouTrack that answers with no
  projects is not a failure. The banner and Settings identify the workspace and its reference, and
  the remedy fits the failure: a reference that names none opens the workspace's new tracker
  credential editor, a rejected token can be replaced for that reference only, and no answer or a
  server error offers Try again, never a token. Both Priority Desk modes show the failure rather
  than empty slots or zero candidates, and recover once the connection is back. Add projects
  refuses to save membership, including through Save and quit, while the project list cannot be
  read or is being read again; the existing membership and the unsaved ticks are both kept.

  A tracker credential reference is used only for the tracker it belongs to on this computer. The
  main process refuses, when a workspace is saved and again before any connection, a reference
  bound here to another YouTrack server, to a Jira site, or to Anthropic, or one that is the other
  tracker's Settings credential, so that credential is never read or sent. Sharing a reference
  between workspaces on the same tracker, and binding a new one, are still allowed. The tracker
  credential editor shows which tracker the reference is for, and is also available under
  machine-local storage, where it saves to this computer's state database only. The reconnect
  advice follows the source the reference actually reads: one read from OpenBao is repaired there,
  and a token that would not be used is never offered. Add projects also refuses to save while a
  fresh read of the project list is still in progress over a cached one.

  The binding is checked where the workspace is written: inside the state database's transaction
  under machine-local storage, and in the serialized article write under per-workspace storage,
  against the merged document and the workspaces as stored at that moment. Two edits made at the
  same time can no longer each bind one unused reference to a different tracker, and an edit made
  before the workspace moved to another server cannot bind a reference through the merge. Edits
  binding one reference on one tracker still both save. A reference is saved only for the tracker
  the editor chose it for: if the workspace's tracker or reference was changed elsewhere while it
  was being edited, the save is refused, even for a reference no workspace uses yet, and the
  editor is reopened to choose again. An unrelated change made meanwhile, such as a rename, still
  merges. Under machine-local storage the Settings YouTrack server used for this check is read
  when the write takes its turn, so a Settings change made just before is always respected. Under
  per-workspace storage, writes are ordered within this application only; this is not a
  transaction shared with other computers, and every connection checks the binding again.

  The Settings credentials are used only where their tracker is known. `youtrack-1` belongs to the
  Settings YouTrack server; when that server is not known, the reference is reported as
  unresolved rather than used. Under per-workspace storage, `jira-1` belongs to the site in the
  Settings Jira profile, and a workspace on another site, or with no profile recorded, is refused
  before its credential is read. Under machine-local storage the Settings Jira site is not
  recorded on the computer, so `jira-1` is reported as unresolved and Vermilian does not read a
  configuration article to find it. Workspaces that already use `jira-1` for that site do not
  count as evidence. To recover, bind a site-specific reference in Manage workspaces (Tracker
  credential…). Legacy storage handles `jira-1` as before.

- **Runway: a ticket with an open prerequisite no longer reads as Blocked** (VERM-267). A ticket moved
  from BLOCKED to In Progress looked stuck, however often the Runway was refreshed, because an open
  prerequisite and a blocked status shared one word. Each Runway row now shows the ticket's own
  status, and an open prerequisite reads **Waiting** (*Waiting on SYNC-3*), also in the All tasks
  badge. **Blocked** is kept for a ticket whose own status is blocked.
- **The Runway is always reachable from the rail** (VERM-266). Priority Desk, Runway and All tasks
  are pinned above the scrolling tree, so a long folder or Unassigned list can no longer scroll them
  out of view. The Unassigned section collapses from its header, starts collapsed, shows its project
  count, and remembers the choice per workspace on this computer.
- **Durable commits on macOS** (VERM-265). On macOS `fsync()` does not flush the drive's write
  cache, and SQLite asks for `F_FULLFSYNC` only when `fullfsync` is on, which it is not by default.
  So, on a Mac, `synchronous=FULL` did not make a commit to the state database (operation journal
  intent, workspace locks) or the Runway database durable against power loss. Every writable
  connection to either database now sets `synchronous=FULL`, `fullfsync=ON` and
  `checkpoint_fullfsync=ON` on macOS, before anything is written (creation and migration included),
  and reads them back; if they cannot be established the database is refused (the state database
  reports `durability-settings`, the Runway database a `durability-settings` error) rather than
  written without durable commits. Linux and Windows are unchanged. Cost on an Apple SSD: a journal
  step commit went from about 0.4 ms to about 10 ms (median); boundary backups are unchanged.
- **Import from Markdown… is easy to find in every Runway state** (VERM-242). It was always in
  the Runway header, but as plain text beside Refresh and Clear Runway…, so it was easy to miss.
  It is now a bordered button, first among the header actions, and an empty Runway, or one whose
  tickets were all removed, offers its own **Import from Markdown…** button too. Replacing a
  Runway never needs Clear Runway first, and the Replace summary names the workspace whose Runway
  it replaces. The import itself, its backups and Restore are unchanged.

- **Closing or quitting right after typing still asks about the unsaved change** (VERM-230).
  The editor's report of a change reaches the main process asynchronously, so a close or quit
  could arrive first and go ahead without asking. When the last report says nothing is
  unsaved, the main process now asks the window what is unsaved before it closes or quits.
  It does not wait on a page that cannot answer: one already unresponsive, or one reloading,
  which loses a question in flight. It goes on with the state it already holds, so an edit it
  knows about still asks.
  This also fixes Cmd-Q and the window's close button going ahead without asking after an edit
  to a ticket's Notes or a URL field in the detail panel (VERM-232, seen on the Mac preview built
  before this fix); end-to-end tests now cover both edits.

- **The Mac preview's data restore no longer brings timer time back** (VERM-221).
  `mac-preview.sh --restore-data` now refuses, changing nothing, while the current data or the
  backup holds a timer checkpoint or recovery file. Restoring an older copy could log time twice,
  and a build from before VERM-206/207 re-sends held time on its own. Settle **Time not logged**
  and **Was this time logged?** in the preview first.

- **"Not this week" no longer silently does nothing just after start-up** (VERM-220). On first
  launch the Priority Desk can show candidates before the app has settled on a workspace, and a
  dismissal made then was saved under no workspace, so the card stayed and nothing said why.
  The button is now unavailable for that moment and enabled once the workspace has settled.

- **Quitting or closing the window with a ticket edit in progress now asks first** (VERM-157).
  The ticket panel's inline editors (summary, text, number and link fields) and a Jira ticket's
  *Why now* save on blur, Enter or their Save button, and Cmd-Q, Ctrl+Q or the window's close
  button blurred nothing, so the edit was lost without a prompt. They now count as unsaved
  changes: the prompt names them (for example "Summary of TEST-2"), **Save** commits them,
  **Quit without saving** or **Close without saving** drops them, and **Cancel** keeps editing.
  The prompt taking the focus no longer commits the edit behind its back.

- **A click on an All tasks column header is no longer lost, and a sort you just chose is not
  undone** (VERM-218). Every board re-render rebuilt the column headers, so a click landing while
  a sort was being saved could do nothing. And when sorts changed quickly, re-reading the settings
  after one save could briefly put the previous sort back while the next was still being saved.
  Headers now stay in place across re-renders, and settings are re-read only once the last
  overlapping save has finished. A failed save now re-reads them too, so the table shows what is
  really saved. The e2e sort test also waits for a new sort to show before reading its direction
  (VERM-219).
- **An intermittent e2e failure in the credential-change tests** (VERM-213). Each check of
  "which token the last read used" looked at the latest fake-tracker read of any ticket, so a
  background YouTrack board read landing after the Jira read under test failed it. Each check now
  looks at the latest read of the ticket it is about. Test-only; the app is unchanged.
- **Time YouTrack refuses is held for you, not re-sent at every start** (VERM-207, part B of
  VERM-205). A recovered timer whose worklog YouTrack rejected (400, 404, 410, 422: a deleted or
  hidden ticket, or time tracking switched off) or refused for authentication (401, 403) was
  posted again at every start, with a toast each time. It is now held and **Time not logged**
  asks what to do: log it once, to the same ticket or another; mark it as already logged; keep
  holding it until the next start; or discard it after a second confirmation. Held time survives
  restarts and is never sent on its own. After a 401 or 403 it is sent only once a credential
  check passes. Only a failure before anything was sent is still retried automatically.

- **A worklog with an uncertain outcome is never sent twice** (VERM-206, part A of VERM-205).
  Vermilian treated any HTTP error answer as "nothing was logged". So when YouTrack logged the
  time and then answered with a server error (500, 502, 503 or 504), or with 408 or 429, the time
  was sent again: at the next start for recovered time, or at the next Stop for a running timer.
  Now only a failure before sending is retried on its own. A 400, 404, 410 or 422 rejection, and a
  401 or 403 authentication failure, keep the time as before. Anything else asks
  **Was this time logged?** first, like a dropped connection.

- **Updating the Mac preview no longer breaks its link** (VERM-216). On every install after the
  first, `app/scripts/mac-preview.sh` failed at its last step with "the preview link is wrong".
  macOS `mv -f` followed the existing `~/Applications/Vermilian Preview.app` link and moved the
  new link inside the previous preview's bundle, so the new build was installed but not linked
  and the old bundle was left changed. The script now replaces the link with `mv -fh` and refuses
  to finish if a temporary link is left inside a bundle. `pnpm test:mac-preview` (macOS) checks
  this in a temporary directory, without touching installed apps.

- **The new-workspace form can always be scrolled into view** (VERM-214). In a short window, with
  several workspaces listed and a backend chosen, the workspace menu ran past the bottom of the
  window. Scrolling the rail did not move it, so **Create** and **Manage workspaces…** could not
  be reached. The menu now fits the space below the workspace switcher and scrolls with the mouse
  wheel.

- **Vermilian ends when the system asks it to** (VERM-204). SIGTERM, SIGINT and SIGHUP (logout,
  `kill`, a closed terminal) were treated as an ordinary quit, which asks about a running timer or
  unsaved changes and waits for an answer, so a Vermilian whose window was out of sight could only
  be killed. A signal now ends it without asking, after a short wait (at most 5 s) for pending
  saves. A running timer's time is kept and logged once at the next start, as after a crash;
  unsaved editor input is lost.

- **A deleted, moved or unreadable ticket no longer shows "[object Object]"** (VERM-203). YouTrack
  and Jira ticket reads now use one shared classification, generalized from the Runway's: 404
  (unavailable: deleted, moved, or not visible to this account; never reported as deleted), 403
  (permission denied), 410 (gone), 401 (authentication required), no answer, a timeout, and a
  tracker server error are each told apart, and the HTTP status now reaches the window. Only the
  first three say anything about the ticket. A failed Jira board-membership check is no longer
  read as "not in this workspace", and a failed exact-key lookup in Jira search no longer erases
  the text matches or hides the key silently. The Runway's behaviour and ordering are unchanged.
  The detail panels' own states and actions follow in VERM-204.
- **A ticket that cannot be read now says why, in both ticket panels** (VERM-204). The YouTrack
  and Jira panels show the reason in plain words: unavailable (deleted, moved, or not visible to
  this account; never "deleted"), permission denied, gone, authentication required, unable to
  connect, a server error, or no answer in time, with what the tracker said. **Retry** asks the
  tracker again, **Open in YouTrack / Jira** opens the ticket's page, and **Keep** closes the panel
  without changing anything. For a ticket saved on the workspace's Runway, **Remove local
  reference** removes it from the Runway after a confirmation naming this computer's local SQLite
  database; nothing is sent to the tracker. The confirmation is for that one reference: selecting
  another ticket, switching workspace or changing a credential while it is open cancels it without
  removing anything, and it does not come back if you return to that ticket or workspace: removing
  needs a new confirmation. A Runway row the tracker could not read now opens the panel.
- **A ticket that fails to refresh no longer looks current** (VERM-204). If the tracker cannot be
  reached (network, timeout, server error, or a local failure), what was read before stays, marked out of date with the
  time it was read, and is read-only until it is read again. After an authentication or permission
  failure, or when the ticket is unavailable, it is no longer shown. Delete and Start timer are
  offered only for a ticket just read successfully. An open delete confirmation is cancelled when
  that stops being true or the tracker connection changes; it does not come back when reads recover,
  and deleting needs a new confirmation.
- **All tasks no longer shows a project it could not read as empty** (VERM-204). Each failed
  project is listed with the reason and a Retry, also when an earlier list of it is cached: that
  list is then marked as out of date, or not shown after an authentication or permission failure.
  Runway tickets that could not be read are now named, each with its reason, on All tasks and the
  Jira board, and open the panel. A reference to a ticket on the other tracker is named and kept in
  its place but never opened, so it is never read through the wrong tracker.
- **Ticket reads are no longer reused across workspaces, connections or credentials** (VERM-204).
  The ticket panels, All tasks' project lists, the Runway's ticket reads and the Jira search are
  keyed by the tracker connection they were read under. A switch of workspace, or a change of
  tracker, account or credential, starts fresh reads, and an answer or error that arrives after
  such a change is discarded; a read is checked again once its connection is resolved, before it is
  sent. Saving a credential in Settings, or changing a workspace's tracker connection, also drops
  the workspace's cached Jira connection, so the replacement credential is used at once, and what
  was read under the old one is no longer shown. A Jira connection still being set up with the old
  credential when it is replaced is never used, never put back, and never displaces the new one.
  Nothing about this is stored, and no credential
  or fingerprint of one leaves the main process.
  **Known limitation (VERM-138):** a Jira credential replaced *outside* Vermilian behind the same
  reference (a rewritten token file, a rotated vault item) is not noticed until a Jira request
  fails or Vermilian restarts. **Restart Vermilian after rotating a Jira credential outside it.**
  YouTrack reads its credential on every request and is not affected.

- **Timer time could be logged twice** (VERM-168). Opening and closing Settings while a timer ran
  (for example during a break) logged the running timer's time as if recovering a crash, and the
  later Stop logged it again. A failed clean-up after Stop, or a checkpoint save that finished after
  the clear, could also leave the time to be logged again at the next start. Stop and crash recovery
  now run in the main process: recovery runs once per start and never for a timer that is still
  running (in this Vermilian or another one); the checkpoint is marked while a worklog is being
  sent, so time YouTrack has accepted is never sent again; checkpoint saves finish in order, each
  through its own temporary file. If YouTrack's answer is lost (the connection drops after
  sending), Vermilian no longer guesses: **Was this time logged?** asks you to check the issue and
  choose to log it, mark it already logged, or decide later.
- **Two intermittent end-to-end test failures on first launch** (VERM-191). On first launch the
  workspace rail shows a default layout before the main process has stored it, so for a moment the
  main process has no layout and no active workspace. Tests treated the project list appearing as
  the app being ready, and read the main process during that moment. The rail now reports when the
  main process holds the layout it shows and has settled on a workspace in it
  (`data-workspace-ready`), and the tests that read workspace state wait for that. A new test holds
  the first layout save open so both failures are reproduced every time. The app's own behaviour is
  unchanged.
- **Another YouTrack article can no longer be overwritten by the configuration** (VERM-167). The
  configuration article was remembered by its ID alone, so after a change of server, or with a damaged
  ID, a save could replace an unrelated article. Vermilian now checks the server, ID, project, title
  and format before every write, and refuses with a message when they do not agree or when two
  articles match.
- **Saving a stand-up never replaces the day's notes** (VERM-167). A failed save could erase them and
  still report success, and two saves at once could keep only one. A failure is now shown, and a
  partly written entry is taken back out.
- **Overlapping saves of the active workspace, the storage mode and credentials all succeed in order**
  (VERM-167), and a failed one keeps the last good file.
- **A default assignee or remembered sort saved for one workspace keeps the others** (VERM-167), even
  when the screen's copy is out of date.
- **A damaged settings file or workspace layout is no longer overwritten** (VERM-166). A settings file
  that could not be read was treated as a first launch, and the next save replaced it. Vermilian now
  leaves it alone, refuses saves, and shows a message naming the file and the reason, with **Try
  again**, **Restore last good settings** and **Start with defaults**. A damaged local workspace
  layout no longer leads to a default layout being shared. Both files are now flushed to disk and
  replaced in one step.
- **Settings saved at the same moment are all kept** (VERM-162). Two overlapping saves could lose one
  of the changes, or make one fail. Saves now run one after another.
- **The last workspace chosen wins** (VERM-160). Choosing the original workspace again while a switch
  was still in flight was ignored, and two quick choices could end on the wrong one or leave the
  screen and the stored choice different. Switches now go one at a time. A switch that fails
  unexpectedly also shows its message.
- **The ticket panel's X can be reached in a narrow window** (VERM-164). When the buttons at the top
  of the YouTrack or Jira ticket panel do not fit, the panel now has a scroll bar at the bottom. The
  panel also no longer extends past the window's left edge.
- **Manage workspaces is readable** (VERM-165). Workspace names are shown in full, on a line of their
  own above the actions, in a wider dialog. The list scrolls on its own with a visible scroll bar,
  and **Done** stays in view. **Delete** now asks directly under the row it belongs to.
- **First launch no longer empties the board while it saves the first layout** (VERM-161). On a
  profile with no saved layout, a second read of the layout could be answered from before the save,
  replace the new layout with nothing and remount the board, losing text typed in its search. The
  layout shown now stays until the save ends. If that first save is refused, the layout also stays,
  and the rail says it could not be saved and offers **Retry**. A ticket opened or a project chosen
  before the active workspace is known also stays.
- **Add projects saves to the workspace it was opened for** (VERM-268). While Vermilian was still
  learning which workspace is active (at start-up, or while a fallback was re-checked), the rail
  could name one workspace above another one's projects, and an open *Add projects* dialog followed
  the rail to another workspace, ticks included, so Save could add and remove projects in the wrong
  one and report success. The rail's name and projects now always come from the same workspace, a new
  workspace is named only once it is shown, and the dialog keeps its workspace. Under per-workspace
  storage, Save is refused, with the reason, once the project list is another workspace's.
- **A launch that cannot use its data directory exits with its own code** (VERM-268). About 1 in 30
  crashed on the way out instead of returning exit code 5, because it exited while Electron was still
  starting. Nothing was opened or written in either case.

### Security

- **Credential and tracker isolation before migration** (VERM-248, ADR-0015 D14). A Jira
  credential replaced outside Vermilian (a rewritten file, a changed command output, a rotated
  vault item) is now used on the next read, as YouTrack's already was: the credential is
  resolved before every Jira read and its fingerprint (a hash kept in the main process) is part
  of the cached provider's key, so the old token is never used again, and what was read under
  it, including a late answer, is discarded. A credential that stops resolving drops the
  provider. Credential resolution is itself protected: a resolution that finishes after a newer
  one, after a credential change in Settings or after a workspace switch can neither install,
  replace nor drop a provider, and the workspace's connection is checked again once the
  credential resolves. One expired by a credential change in Settings or a workspace switch is
  discarded even when the provider installed since uses the very same credential. A YouTrack
  resolution that finishes after a newer one, a Settings change or a switch is discarded too,
  and no longer replaces the newer credential identity, which had caused one more reset and
  re-read of the board. Every tracker-data cache (project and issue lists, search, field values,
  Jira lists and polls, Priority Desk, Daily Review, Runway tickets and import lookups, the
  shared Jira profile) is reset when the connection or credential changes, including when the
  first context is learnt at start-up, so data read under one is never shown under another. A
  late Jira poll or read is checked against the context it was asked under before it touches
  the board, and rollbacks after a failed save never put old data back. A
  workspace switch now also supersedes a tracker read that began while the switch was being
  written, which could otherwise resolve the previous workspace's connection under the new
  workspace. A new Jira token saved from the reconnect state, or a new source set in Settings,
  reconnects the board without **Try again**. New
  shared rules (`trackerIdentity`) for the coming import: memberships match by tracker kind,
  server and internal ID, and a short-name match is only a suggestion needing confirmation. An
  imported credential reference resolves only when it is bound here exclusively to the same
  tracker. One also bound to another tracker is ambiguous, one bound only to another is a
  mismatch, and one bound to none stays unresolved until it is bound explicitly, even when a
  credential source for it is configured. Exports are screened for secrets and
  credential-source configuration.
- **tar raised to 7.5.24 in the build toolchain** (VERM-193), fixing Dependabot alert 117
  (GHSA-ph3c-p786-j4rp). tar is reached only through node-gyp in the Electron Forge toolchain and is
  not part of the packaged app. tar's remaining alerts are fixed only in tar 8, which node-gyp
  cannot use yet. They stay open under a temporary, reviewed risk acceptance (VERM-192, VERM-194),
  including two that GitHub had dismissed automatically and that were reopened. Four further
  advisories, which GitHub records only against tar 7.5.22 and later, became alerts when 7.5.24
  merged. The code they describe is identical in every tar 7 release from 7.5.21 on, so 7.5.24
  is still the safest tar 7 and they are assessed under VERM-193.
- **Each platform's package is checked for node-tar code in CI** (VERM-193). The SQLite packaged
  check now also inspects every freshly built package (Linux x64 and arm64, macOS, Windows) and
  uploads a small report, including which node-gyp built native dependencies during install.
- **Automatic Dependabot dismissals are not risk acceptance** (VERM-55). The dependency
  maintenance policy in `RUNBOOK.md` now says how build-time and release dependencies are judged,
  and that any temporary risk acceptance is documented, approved and reviewed on a schedule.
- **A security upgrade must now show a net security improvement** (VERM-55, VERM-193). Before
  one is approved, the advisories for both the installed and the proposed version are listed,
  with what the upgrade resolves, what it brings in, how each is reached, compatibility, a
  written justification, and a check of the alerts on `main` after the merge.
- **minimatch raised to 11.0.10 in the build toolchain** (VERM-217), fixing Dependabot alert
  132 (GHSA-3924-r96c-gp9w). It is used only by Electron Forge's packager and is not in the
  packaged app. glob 7.2.3 (alert 131) has no compatible fix: every package that uses it needs
  glob 7, and the fix exists only in glob 14. It stays open with a written assessment.
- **No native module is compiled when dependencies are installed** (VERM-195). The `.dmg` maker
  needed two native modules, and building them made node-gyp download and unpack the Node
  headers with node-tar on every Mac install and on the release runner. Removing that maker also
  removes the image-size version behind Dependabot alert 72. CI now fails if any platform builds
  natively during install, checked without a dependency cache, and checks the macOS ZIP against
  the packaged app and the previous release.
- **Release builds can no longer publish** (VERM-195 Part 2). The release workflow now builds
  each platform in a job with a read-only token, no publishing credential and no dependency
  cache. Each build records every file's sha256 and its provenance: the workflow run, commit,
  runner and toolchain. A separate job builds and runs nothing. Before uploading anything, it
  refuses a set that is incomplete, from another run or commit, or altered after the build. It
  then checks the draft release's assets against `checksums.txt` before publishing. The Homebrew
  and Scoop tokens now sit in a job with no other credential. A pull request that changes the
  release path builds and verifies everything without publishing. This narrows what one
  compromised step can do, but it does not prove a package is uncompromised.
- **Only a signed tag can release** (VERM-195). A tag named like a version used to be enough
  to start a release. Now the workflow builds nothing unless the tag is an annotated tag signed
  by a key in `.github/release-signers` and points at the run's commit. The publish job checks
  it again before uploading. The Homebrew and Scoop tokens move to a `release` environment that
  only version tags can use, so a pull request cannot read them.

## [1.9.0] - 2026-12-02

This release announces **Work in ConTower** and has no functional change from v1.8.2, which already
contains it. If you use v1.8.2, you do not need to update.

### Changed

- **Work in ConTower is now documented** (VERM-129). It stays optional and off by default. To use
  it, install ConTower 0.3.0 or later on the same computer (Linux or macOS) and turn on
  **Settings → ConTower**. The button in a ticket's panel then goes to the lane already working the
  ticket, or starts work in a lane you have marked in ConTower. Opening a ticket never sends
  anything.

## [1.8.2] - 2026-12-02

### Added

- **Work in ConTower, off by default** (VERM-124). Turned on in **Settings → ConTower**, it adds a
  **Work in ConTower** button to the YouTrack and Jira ticket panels. The button asks ConTower, a
  separate optional desktop app on the same computer, to work that ticket. While it is off the button
  is hidden and nothing changes. This entry was missing when v1.8.2 was published.

### Fixed

- **Saving no longer reverts another computer's configuration changes** (VERM-151). With
  per-workspace storage, a workspace, folder, project or board-settings save made from an out-of-date
  list wrote that whole list back and undid what another computer had changed. A save now carries
  only your change; other changes are kept, including projects added to the same folder. If the same
  thing was changed on both computers, Vermilian says so and does not save yours; make it again. A
  change made while offline fails at once instead of being sent later. Two saves landing at the same
  instant can still lose one, because YouTrack accepts every article write unconditionally.

## [1.8.1] - 2026-11-28

### Added

- **Confirmation before quitting with unsaved changes** (VERM-123). Quitting while an editor holds
  changes you have not saved — Settings, **+ Add projects**, a workspace's AI credential, master
  plan or prerequisites, or the Jira projects picker — asks **Save and quit**, **Quit without
  saving** or **Cancel**, and lists what is unsaved. **Save and quit** quits only once every save
  has succeeded; a failed save keeps the editor open with your changes so you can try again.
  Quitting also waits for saves already under way, and if the workspace layout and board settings
  cannot be written to YouTrack, Vermilian says so before it exits.
- **Closing the window on macOS stays separate from quitting** (VERM-123). Closing the window with
  unsaved changes asks **Save and close**, **Close without saving** or **Cancel**, and the window
  finishes any pending workspace save before it goes; Vermilian keeps running. If a later quit, with no window open, cannot save, a system dialog
  offers **Try again**, **Quit without saving** or **Cancel**.

### Fixed

- **Vermilian opens on the workspace you last chose** (VERM-123). If the workspace list was briefly
  incomplete at start-up, as on the first launch after upgrading from 1.7.0 to 1.8.0, Vermilian
  opened on another workspace and the next click saved that one as your choice. It now treats such
  a start-up answer as provisional: it checks again every 5 seconds for up to a minute, switches to
  your saved workspace as soon as it is listed, and never overwrites your saved choice in the
  meantime. When the saved workspace is missing, the log records the workspace IDs involved, never
  their names.

## [1.8.0] - 2026-11-27

### Changed

- **Add projects shows short names, ranks by them, and stays current** (VERM-120). Each row of a
  workspace's **+ Add projects** picker now shows the project's YouTrack short name (`KEVIN`,
  `VERM`) beside its long name, so a project whose long name is a prefix of its siblings' ("Kevin"
  beside "Kevin - PIM") can be told apart. The search, now labelled **Filter by key or name**,
  lists an exact short-name match first, then short names that start with the query, then any
  other match. Opening the picker reloads the project list from YouTrack, and the list also
  reloads when you return to the window after a minute, so a project renamed in YouTrack appears
  under its new name without **Force resync from server** or a restart.

- **RUNBOOK: which OpenBao instance holds a credential** (VERM-119). The *OpenBao credential
  storage* section now says to store a scope's credentials in the instance designated for the host
  where Vermilian uses them, work-service credentials such as a Jira token included, and to give
  each scope its own AppRole with nothing reused across instances. It replaces the earlier advice to
  keep work and personal credentials on separate instances. It also notes that **Move credentials to
  OpenBao** moves every credential in the scope that has a source, Jira included. Documentation
  only.

## [1.7.0] - 2026-11-26

### Added

- **Workspace Runways** (VERM-75). Each workspace keeps its own ordered list of the tickets to work
  on, from YouTrack or Jira: numbered **Runway #1**, **#2**, **#3**…, with section headings and
  notes between them, stored on this computer in `runway-metadata.sqlite`. The entries below make up
  the feature.
- **Runway storage and the IPC contract** (VERM-78, VERM-80, VERM-81, VERM-82).
  - **Runway database schema version 2** (VERM-78), the storage for Workspace Runways: a new
    `runway_item` table holds each workspace's numbered Runway order. An existing version 1
    `runway-metadata.sqlite` is upgraded on first open, additively, after a verified copy of it is
    written to `runway-backups/runway-pre-v2-migration-<time>.sqlite`. If that copy cannot be
    written the file is left at version 1, unchanged. Priority Desk data is not altered.
  - **Runway order store** (VERM-80), the main-process operations behind a Workspace Runway: add a
    ticket at the end or at #N, remove a row, move a row to #N, and move it up or down. Each
    operation is one database transaction that renumbers the workspace, so positions are always
    1..N with no gaps. A number past the end means last. Only rows whose position actually changes
    get a new change time, so a move that changes nothing records no change. The same ticket can
    sit at different positions in different workspaces. Adding a ticket never changes a
    workspace's projects or folders, and never writes to the tracker.
  - **Runway section and note rows, and a ticket-only Runway #** (VERM-81). A Runway can hold
    section headings and notes, each with its text and an indent of 0 to 4, at any row. The
    Runway # counts tickets only: it is worked out each time the Runway is read, so a section or
    note never uses up a number. Adding a ticket at #N puts it just before the ticket that holds
    #N now; moving a ticket to #N moves it in among the tickets while sections and notes stay where
    they are. A number past the last ticket puts it right after the last ticket.
  - **Runway IPC and preload contract** (VERM-82). The renderer can now list a workspace's Runway
    and add, remove and move its tickets, sections and notes through `window.vermilian.runwayItems*`.
    The main process looks up the workspace in the workspace configuration and refuses an unknown
    one. Changes are accepted for the active workspace only. A ticket must come from the
    workspace's own tracker, from any project on it. A workspace with no tracker setting (older
    shared storage) counts as YouTrack. Every refusal happens before anything is written. Listing
    is read-only. Every change waits its turn behind the Runway write gate, so it cannot land in
    the middle of a snapshot import. The workspace and its tracker are checked again inside the
    gate, just before the write, so a change made for one workspace is refused if you switch to
    another while it waits.
- **Reading Runway tickets from their tracker** (VERM-83, VERM-84).
  - **Runway tickets are read from their tracker** (VERM-84). A new main-process read,
    `runwayItemsResolve`, fetches every ticket on a workspace's Runway in batches, on that
    workspace's own connection, and nothing falls back to another credential. Under per-workspace
    storage that is the workspace's own YouTrack credential reference or Jira connection, never the
    Settings YouTrack token. Under legacy shared storage, where no workspace has a credential of its
    own, it is the Settings YouTrack connection every workspace already uses. Each ticket row reads
    as resolved, **Missing or not readable** (the tracker answered 404, which means either),
    **Not readable** (an explicit refusal), **Missing** (the tracker confirmed it is gone), or
    **Wrong tracker** (the row names a ticket on the other tracker; it is kept and not read). The
    row and its number are always kept. If a batch fails because one ticket is unavailable, the
    tickets are read one at a time so the readable ones still load. A rejected credential is one
    workspace-level error with no further reads. A network failure, a timeout, a rate limit or a
    server error is a refresh error, never a ticket state.
  **Jira Runway tickets open in the detail panel and exact-key search** (VERM-83). A Jira workspace
      reads a ticket that is in one of its projects, on its own Runway, or on one of its boards,
      checked in that order by one rule shared by the detail panel, the moved-issue recheck and
      exact-key search. Boards are asked only when the project and Runway checks say no, on the
      workspace's own connection. A key the workspace may not read is never sent to Jira, and text
      search still covers only its projects and boards.
- **The Runway view: add, reorder and remove** (VERM-85, VERM-86, VERM-87).
  - **Runway view** (VERM-85). A new **Runway** entry in the left rail, between Priority Desk and
    All tasks, shows the active workspace's Runway in its saved order: numbered tickets, section
    headings and notes. It works for YouTrack and Jira workspaces, including one with no board
    projects. A ticket that could not be read stays in place with its number, its state and the
    reason. Clicking a resolved ticket opens the workspace's detail panel, and closing it keeps the
    list's order and scroll position. A Jira ticket that is only on the Runway now opens in the Jira
    panel too.
  - **Add a ticket to the Runway** (VERM-86). The Runway view has an **Add** box that takes a ticket
    key, a ticket link, or search text, with an optional **at #N** (the end by default). A link must
    be on the workspace's own tracker; a link to any other host, the other tracker included, is
    refused before any request. Add or Enter checks that exact key once, on the workspace's own
    connection, and adds it through the Runway write gate. That works for a Jira workspace with no
    projects or boards too, without widening search or detail reads. A key the tracker answers 404
    for is refused with *Ticket missing or not readable with this workspace's credential.*, a
    timeout can be retried, and a ticket already on the Runway — under its key, or for YouTrack its
    entity ID — is refused and keeps its number. Any workspace switch while the add is pending,
    including a round trip back to the same workspace, cancels it. YouTrack project-view links
    (`…/projects/PROJECT/issues/KEY`) are accepted too. The order is unchanged by every refusal, and
    no project ever moves.
  - **Reorder and remove on the Runway** (VERM-87). Every Runway view row has a drag handle, **↑**
    and **↓**, and **Remove**; ticket rows also have **Move to #** and a **#** field you can click
    and type a number into. ↑ and ↓ swap the row with the one immediately beside it: crossing a
    heading or note keeps the Runway #, crossing a ticket changes it by one. A typed # past the end
    moves the ticket last; one that is not a whole number of 1 or more is refused and nothing moves.
    Remove asks first, on the row (*Remove READ-12 from this Runway?*, or a heading's or note's own
    text), and takes that row off the active workspace's Runway only — the tracker ticket and any
    other workspace's Runway are untouched. Each action is one write through the Runway write gate,
    positions and Runway # stay dense, and the order survives a restart. Any workspace switch while
    an edit waits for the write gate cancels it — a round trip back to the same workspace included —
    and leaves both Runways as they were.
- **Runway # outside the Runway view** (VERM-88, VERM-90).
  - **Runway # in the ticket detail panel** (VERM-88). The YouTrack and Jira detail panels show the
    ticket's **Runway #** on the active workspace's Runway. A ticket not on it offers **Add at end**
    and **Add at #**; one on it offers **Move to #** and **Remove**, which asks first
    (*Remove READ-12 from this Runway?*). The Runway view follows each change at once. The control
    does not depend on the Priority Desk, so a Jira ticket with no Desk slot has it too. The panel
    finds the ticket's row under any ID it goes by — including a YouTrack entity ID, or a Jira key
    the ticket has since moved from — and moves or removes that row as stored, rather than adding
    the ticket a second time. Adds use the Runway view's own checked, gated add; nothing is written
    to the tracker.
  - **Runway # in All tasks** (VERM-90). YouTrack's All tasks table has a **Runway #** column,
    and each Jira card a Runway # badge beside its key. It shows the ticket's Runway # on the active
    workspace's Runway, blank when it has none. Clicking it opens the detail panel's Runway #
    control in a popover — Add at end, Add at #, Move to #, Remove — without opening the ticket.
    Focus moves into the popover and Escape returns it to the badge; opening another closes it; a
    bottom row opens it above so its controls stay on screen.
- **Runway tickets in All tasks** (VERM-89). All tasks, YouTrack and Jira, lists the workspace's
  project (and Jira board) issues plus the tickets added to its Runway from outside them, each
  exactly once: a ticket both in a project and on the Runway appears once. A workspace with no
  projects now has All tasks as soon as its Runway has tickets; *Select a project* is only for a
  workspace with neither. A Jira workspace with no projects or boards says so above its Runway
  cards. A closed Runway ticket follows **Show closed** / **Show done** like any other, and when
  that hides every ticket the view says *All tickets are hidden by the current filter* and offers
  the toggle. A Runway ticket the tracker cannot read stays in the Runway view only; if the Runway
  lookup fails, the project and board tickets still show. When All tasks is empty because its
  Runway tickets cannot be read, it says so and offers **Open Runway**, beside the toggle when
  closed tickets are hidden too. A ticket removed from the Runway leaves All tasks at once (one in
  a project stays, through its project). Inline edits to an outside Runway ticket show in its row.
- **Sorting** (VERM-91, VERM-92, VERM-93).
  **Ticket ID and priority sort rules** (VERM-91). **Ticket ID** compares the project prefix as
      text, then the final number numerically: `OPS-956` before `OPS-4089` ascending, the reverse
      descending. Under **Tracker priority** a ticket whose priority is unknown comes after every
      ranked one in both directions, before tickets with no priority. **Runway #** and **Tracker
      priority** break ties by ascending ticket ID in either direction.
  - **All tasks sort** (VERM-92). YouTrack's All tasks has a **Sort** control: **Runway #**,
    **Tracker priority** or **Ticket ID**, each ascending or descending, and **Clear sort**. A chosen
    sort lists every visible ticket as one flat list, with no status sections, so the Runway # reads
    straight down; filters still apply. Clicking the **Runway #** or **Priority** column header
    chooses the same sort; the other headers stay a temporary sort inside the status sections.
    Tracker priority ranks each ticket by **its own project's configured Priority bundle** — read
    from YouTrack on the workspace's own connection, including for tickets added to the Runway from
    outside the workspace's projects — not by a built-in list. Each
    workspace remembers its own sort on this computer (in `app-config.json`), so it survives a
    restart; it is never in a Runway snapshot or the tracker. Sorting never writes a Runway position
    or a tracker field.
  - **Sorting cards within Kanban columns** (VERM-93). Jira's All tasks board has the **Sort**
    control too: Runway #, Tracker priority or Ticket ID, ascending or descending, ordering the cards
    inside each status column; the columns stay where they are, and Clear sort returns to the usual
    order. It shares the All tasks sort. Tracker priority ranks each card by its own project's
    priority scheme, Runway tickets from other projects included. The Kanban view of YouTrack project
    boards gets the same control, with its **own** remembered sort per workspace on this computer,
    and each Kanban card now shows the Runway # cell with its Add / Move / Remove popover; pressing it
    never drags the card.
- **Blockers and order conflicts** (VERM-94, VERM-95, VERM-96, VERM-97, VERM-98). Each Runway
  ticket's links are read on its workspace's own connection, YouTrack links and Jira issue links
  alike, and its state is worked out on every read: **Ready**, **Blocked**, **Unknown** or **Done**.
  A prerequisite on the Runway is named with its number (*Blocked by SYNC-3 (#2 here).*); one
  outside it is *external*, with **Add KEY to Runway**, which puts it immediately above the blocked
  ticket. A prerequisite placed after its dependent shows *Order conflict — SYNC-3 is #5, after this
  (#2)* with **Move prerequisite above**. Nothing moves until you click, and both actions find the
  dependent's current position inside the write. All tasks shows a badge beside the Runway # only
  for Blocked or Unknown, with the reason on hover. Which link types count is set per workspace
  under per-workspace storage, in **Manage workspaces → Prerequisites…**; the defaults are
  YouTrack's Depend and Jira's Blocks, and Subtask never counts. Blocker state is never written
  anywhere.
- **Runway # on the Desk, Desk slot on the Runway** (VERM-99). Desk cards and Choose next candidates
  show the ticket's **Runway #N** in the active workspace (**Runway #?** when its position cannot be
  verified). Runway and All tasks rows show a read-only **Now**, **Next** or **Then** chip when the
  ticket holds that Desk slot in this workspace. The two stay independent: Runway #1 is not the
  Desk's Now, and promoting or demoting on the Desk never moves a Runway position.
- **Import a schedule from Markdown** (VERM-100, VERM-101, VERM-102, VERM-103, VERM-104, VERM-105).
  **Import from Markdown…** in the Runway view reads a Markdown file of at most 1 MiB and shows a
  preview; nothing is written until **Apply**, and **Cancel** leaves the Runway database
  byte-identical. Each `##` heading proposes a workspace, new or mapped to an existing one by name.
  List items that start with a key or ticket link become numbered tickets in file order, `###`
  headings become sections and paragraphs become notes; keys in prose, nested bullets, tables or
  code are listed under **References**, unticked. Each group's tickets are checked on the chosen
  workspace's own connection, and a key that cannot be read is kept as a note. The grouping can be
  corrected — rename, merge, split a `###` into its own workspace, map to another workspace, choose
  the connection, skip, tick References — with **Undo** and **Reset**. **Apply** checks the tickets
  again, backs up the Runway database to `runway-backups/`, creates any new workspaces (each copying
  only the chosen workspace's connection and credential reference), then writes all Runway rows in
  one transaction. If the import fails, no partial set of Runway rows is committed. A backup already
  created is kept. Vermilian attempts to remove workspaces it created and reports anything that
  needs manual cleanup or inspection.
  Importing into a Runway that already has rows is append-only: rows already there keep their place
  and Runway #, only missing tickets, sections and notes are added at the end, *Not in this file*
  lists the Runway's other tickets, *Nothing new to add* disables **Apply**, and *Unable to verify*
  holds back new tickets while a saved one cannot be read. Importing never adds a project to a
  workspace.
- **Runway, sort and import never start an agent** (VERM-106). They never start an agent such as
  Claude Code, never send input to tmux and never invoke ConTower; the only process they can start
  is a workspace's own shell-command credential, when a ticket read needs its token. A packaged test
  checks every Runway, sort and import handler with a process recorder compiled only into e2e
  builds; `pnpm test:e2e` now always packages that build, and `pnpm test:release-isolation` checks a
  release package has none of it.
- **Runway snapshots** (VERM-79).
  - **Runway snapshots record where they came from** (VERM-79). An exported snapshot is version 2,
    includes the Runway order, and records the computer that exported it and when. The import
    preview shows both, and warns before you confirm when this computer has Runway changes newer
    than the snapshot, naming the latest one. It also compares records where no timestamp can tell
    which copy is newer: it warns when the import would change a dismissal, or restore a Desk entry
    or Runway row that is not on this computer (perhaps removed after the export). A snapshot that
    holds exactly this computer's data shows no warning.
- **Documentation** (VERM-76, VERM-77, VERM-107). The Workspace Runways spec
  (`spec/features/workspace-runway.md`) and ADR-0012, and the feature in the README, the RUNBOOK
  (*Runway database, backups and recovery*) and the AI help desk.

### Changed

- **Snapshot import accepts version 1 and version 2 snapshots** (VERM-79). A version 1 snapshot
  is upgraded in the private staging copy, never in the live database. Its preview says so,
  shows the exporting computer and export time as *Not recorded (version 1 snapshot)*, and warns
  that Vermilian cannot tell whether this computer has newer Runway changes.
- **Electron 45** (VERM-55). Electron 44.11.3 → 45.4.1, which also updates the bundled
  Chromium and Node.js.
- **Routine dependency updates** (VERM-55). @tanstack/react-query 5.108.3, @vibe/core 4.5.39,
  ESLint 10.15.0, globals 17.14.0, Playwright 1.65.1, and the `pnpm/action-setup` 6.1.1 and
  `actions/setup-node` 7.1.0 CI actions. Dependabot now sends compatible minor and patch npm
  updates as one weekly pull request. The dependency maintenance policy is in `RUNBOOK.md`.
- **Anthropic SDK 1.x** (VERM-55). `@anthropic-ai/sdk` 0.128.0 → 1.12.0. Claude requests now
  use API version `2026-10-21` and send the API key as `Authorization: Bearer` instead of
  `x-api-key`. Vermilian sends no sampling parameters, documents or citations, so nothing
  that version rejects.
- **Weekly dependency updates** (VERM-55). React and React DOM 19.3.1, Vitest 5.1.1,
  Zustand 5.1.0, @vibe/icons 4.2.0 and @tanstack/react-query-devtools 5.108.3. The devtools
  panel does not ship in the packaged app, so its new dependencies do not either.
- **Electron Forge 8** (VERM-55). Packaging moves from Electron Forge 7.11.2 to 8.0.1 and the
  Linux AppImage maker from 5.3.1 to 6.0.0. The main and preload bundles are now `main.cjs` and
  `preload.cjs`. Nothing changes for users.
- **Ticket fields use each project's own values** (VERM-117). Boards, filters, the Priority Desk and
  the detail panel's dropdowns (Status, Priority, Category and the other select fields) read each
  project's own configured values instead of fixed built-in lists. While a project's values are
  being re-read, its editors show the saved value and wait; a failed read offers **Retry**.

### Fixed

- **Creating a task no longer fails with "entity … ({1}) was not found"** (VERM-115). New task and
  AI create offered fixed Status and Category lists and defaulted Status to `To do`, and AI create
  sent whatever status or category Claude returned, so a value the project did not have was
  refused. Both forms now read Status, Priority and Category from the selected project's own
  configuration: its active values, and its configured default or blank. A blank field is left
  out so YouTrack applies its own default. Switching project re-reads the options and clears and
  flags any choice the new project lacks. A failed read keeps the draft and offers **Retry**.
  When the project is known, AI create gives Claude that project's allowed values. Before the
  review form opens, it clears and flags any suggestion the matched project does not offer.
  Before creating, the main process rechecks the active workspace, the project and every value,
  and sends nothing if one fails. Every read and create runs on the YouTrack connection of the
  workspace the request came from. Switching workspace while the AI is answering cancels the
  lookup for the project it chose, and nothing is created. The automatic `Date time entered`
  stamp is sent only when the project defines that field as a date field, with the `$type`
  that field takes (`SimpleIssueCustomField` for date and time, `DateIssueCustomField` for
  date). Before, it was always sent as `DateIssueCustomField`. YouTrack's unfilled
  `({1})` message is never shown raw. A field and value are named only when the response
  names them or a fresh read confirms the value is no longer offered. Otherwise it says
  "YouTrack rejected the request but did not identify the field" and offers **Refresh project
  options**.

- **Stand-up and Daily Review no longer fail with "Can't parse search query"** (VERM-114). The
  stand-up query named hard-coded statuses, including `Working on it`, which had been removed from
  YouTrack, and YouTrack rejects a whole query when one value is unknown; the Priority Desk Daily
  Review shared that read and failed the same way. Both now read each project's own Status values
  from its configuration and query only those. Resolved states count as done, except `Wont do`,
  and a project can override any value in its workspace document (`youtrackProjects`, see
  RUNBOOK *Stand-up status mapping*). A project with no state for a group is named, and the other
  groups are still reported. Results are now read page by page until YouTrack has no more, where
  one request used to stop at 500 issues without saying so. Under per-workspace storage, Daily
  Review now reads through its workspace's own connection, as the stand-up already did. It starts
  a read only for the active workspace, and its completed work is cached per workspace, so a slow
  answer for one workspace can no longer appear after you switch to another.

- **AI features work with newer Claude models** (VERM-113). AI create task and Recommendations
  no longer force the model to call their tool. Claude Opus 5.5, Claude Sonnet 5.5 and the
  Fable and Mythos 5.1 and later models reject a forced tool call, so both features failed when
  one of those models was set in Settings → AI. They now ask for the tool call and try once more
  if the reply comes back as plain text. AI create task, Recommendations and Stand-up also leave
  more room for the reply, because newer models always think first and that counts toward the
  limit. A reply that is cut off or declined now says so, instead of reporting "no structured
  output" or showing a truncated stand-up. **Test Claude key** now looks up the configured model
  instead of sending a one-word message. It costs nothing, and it says when the key works but
  the model name is wrong.
- **All tasks could show the previous workspace's issues** (found under VERM-92). Its project
  issues were remembered by the time each read finished, and two projects' reads can finish in the
  same millisecond, so switching workspace could leave the old workspace's issues in the table.
  They are now remembered by project as well.
- **Dialog headings and warnings are no longer clipped** (VERM-109, VERM-116, VERM-118). Every
  dialog — Stand-Up, Create task, AI create, Daily Review, the Settings confirmations, Manage
  workspaces and the rest — now uses the layout that keeps its heading clear of the close button;
  before, headings sat in the top-left corner under it. Warning boxes in the Runway snapshot import
  dialog no longer run past its right edge.

## [1.6.0] - 2026-11-19

### Added

- **OpenBao credential storage** (VERM-64). **Settings → OpenBao credential storage** adds OpenBao
  as a fourth place to keep credentials, beside a shell command, a file and the system keychain.
  Each workspace, and this machine's Settings credentials, has its own server, login and secret
  path. **Move credentials to OpenBao** copies each credential, reads it back to verify it, and
  only then switches over; the originals stay until you remove them. If OpenBao is unavailable,
  operations that need a credential stop with a clear message: Vermilian never falls back to
  another store. Credentials in OpenBao do not depend on the macOS keychain, so an upgrade to a
  differently signed build cannot lock them out.
- **Default assignee** (VERM-68). Settings has a per-workspace **Default assignee**. Once it is
  set, All tasks on YouTrack and Jira opens showing only that person's issues, with a toggle to
  show everyone for the session. Search still finds other people's issues.
- **Filter the Jira board by every status** (VERM-67). The status pills list every workflow status
  in the workspace's chosen projects, including statuses with no loaded issue, and share the saved
  choice with the **Columns…** menu. In Progress cannot be hidden, and its column shows even when
  empty.
- **Open a Jira issue from its detail panel** (VERM-66). The key in the Jira detail panel's header
  opens the issue on the workspace's Jira site in your default browser.
- **AI help desk** (VERM-65). `docs/ai-help-desk.md` gives AI agents a task index, common
  misreadings and verified steps for each Vermilian function on both backends, including OpenBao
  credential storage.

### Changed

- **Jira card IDs are green** (VERM-69). The ticket ID on each Jira All tasks card is green in both
  themes and meets WCAG AA contrast, including on a selected card.

### Fixed

- **Deleting a workspace works under per-workspace storage** (VERM-72). **Delete** was offered but
  always refused, and deleting the active workspace still switched you away from it. It now moves
  the projects if you choose a destination, then permanently deletes the workspace's configuration
  article from YouTrack for every computer. If the delete is refused, the workspace stays, you stay
  on it, and the reason is shown.
- **Refused workspace changes are now reported** (VERM-72). A rename, reorder or other workspace
  layout change that could not be saved used to fail silently; it now shows the reason.
- **Stop and start new no longer loses unlogged time** (VERM-70). If YouTrack refuses the worklog,
  the current timer keeps running and the new one does not start, so the time can still be logged.
- **The timer honours the OS notifications setting** (VERM-71). Work-block and break notifications
  used to fire whether the setting was on or off.
- **A middle click on a Jira key opens your browser** (VERM-66), not a new Vermilian window.
- **Saved settings reach the board immediately** (VERM-68). The board read the configuration under
  its own cache key, so a saved setting did not apply until the data went stale.

## [1.5.0] - 2026-11-16

### Added

- **Hide status columns on a Jira board** (VERM-60). A **Columns…** menu in the Jira board
  header lists every status column with a checkbox; unchecked columns are hidden. The choice is
  saved in the workspace, so it applies on every computer. Hidden columns are never silent: a
  line under the board names them with their issue counts, such as "1 hidden: Blocked (4)".

- **Jira workspaces can choose Jira boards** (VERM-59), not only projects. The picker
  (**Choose projects and boards…**) lists the boards your Jira account can see, from the Agile
  API, read-only. A chosen board shows the issues its own saved filter picks, from any project,
  so a team can work from one board when several share a project. Boards and projects can be
  combined; an issue in both shows once, and its Priority Desk star and rank are shared. The
  incremental poll, Show done, the board search and the detail panel all work for board issues.
  Vermilian only reads boards the workspace chose, and opens an issue outside its projects only
  when Jira confirms it is on one of those boards.
- **Test connection names missing Jira token scopes** (VERM-59). A scoped token needs
  `read:jira-work`, and `read:board-scope:jira-software` for boards; Settings and the connection
  docs now say so.
- **Search above the board** (VERM-61). The All tasks board and Jira workspace boards have
  a search box above the cards. Typing filters the loaded cards by key or summary at once;
  Enter, or a term no loaded card matches, searches the backend and lists issues that are
  not on the board, Done included. Picking a result opens its detail panel. Press **/** to
  focus the box. Jira columns show "N of M" while filtering.
- **The top-bar search follows the workspace's backend** (VERM-61). In a Jira workspace it
  searches that workspace's own Jira projects, through that workspace's own credential, and
  never YouTrack. A rejected token or missing scope shows Jira's own message.
- **Filter boards by Assignee** (VERM-62). The All tasks board, Jira workspace boards and
  every project board's filter bar have an **Assignee** section: pills for **Me**,
  **Unassigned**, and each other person assigned to a loaded issue. Pills combine with OR,
  and with AND against the other filters and the search text. **Me** is the YouTrack login
  set in Settings, or the Jira workspace's own account. On All tasks, the existing
  **Assigned to me** button now toggles the same Me pill. Filters are not saved between
  sessions.

### Security

- **Credentials are never stored as plain text any more** (VERM-57). When the system
  keychain cannot encrypt a pasted YouTrack token, Claude key or Jira token, Settings now
  refuses the save and points to the shell-command or file source, instead of quietly
  writing a plain-text file. Plain-text copies left by earlier versions are encrypted at
  startup once the keychain works, and Settings shows any that remain, with an
  **Encrypt now** button.

### Fixed

- **A newer credential is no longer shadowed by an older encrypted copy** (VERM-57). The
  old plain-text fallback left the previous encrypted file in place and read it first, so
  the stale secret won once encryption worked again.
- **A Jira workspace's rail no longer opens the YouTrack project picker** (VERM-58). The
  rail button now reads **+ Choose Jira projects** and opens the Jira picker, so the
  workspace's projects can be chosen from the rail even while the Priority Desk is showing.
- **Settings → Test uses the same credential source the app does** (VERM-57). A failing
  token command or missing token file no longer falls through to a saved credential and
  passes the test while workspace activation refuses it. The failure names the source,
  and a saved credential that can no longer be decrypted is reported in Settings.

## [1.4.0] - 2026-11-15

### Added

- **The Add projects dialog has a search box** (VERM-13). Typing narrows the list to
  projects whose name or short name contains the text, ignoring case. The box has focus
  when the dialog opens, and a message shows when nothing matches. Filtering only changes
  what is shown: a project ticked and then filtered out of view stays ticked, is saved,
  and is counted in the "will move out of" notice.

### Fixed

- **The e2e suite no longer leaks an Electron profile per test** (VERM-54). Every launch
  left a `vermilian-e2e-*` directory in the temp directory. 9,614 of them built up on one
  workstation and used up its `/tmp` inodes. Profiles now live in one folder per run, which
  is removed when the run ends. The next run sweeps leftovers older than an hour, and
  `VERMILIAN_E2E_KEEP_PROFILES=1` keeps them. The live acceptance harness now removes its
  profile once it has copied the evidence files out.

## [1.3.0] - 2026-11-15

Workspaces become the isolation boundary (ADR-0011), Jira boards arrive read-only, and
per-workspace configuration storage can be switched on. **Installing or starting 1.3.0 changes
nothing about where configuration is stored:** `_vermilian-config` stays authoritative until
you explicitly activate per-workspace storage in **Settings → Workspace storage**. Upgrade
every computer that runs Vermilian before activating, because v1.2.10 and older cannot see
the activation marker (see `RUNBOOK.md` → *Per-workspace configuration storage*).

### Added

- **Jira connection in Settings → Jira** (VERM-18, VERM-19, VERM-20): site URL, account
  email, and a token from a shell command, a file or the OS keyring. **Test connection**
  detects the site's cloudId and checks the token. The site URL, email and cloudId are shared
  between computers through a separate `_vermilian-jira-overlay` article; the token never
  leaves the computer it is configured on.
- **Read-only Jira boards** (VERM-21, VERM-27 to VERM-35, VERM-39, VERM-40). A workspace
  is created as either YouTrack or Jira, with no default. A Jira workspace chooses its Jira
  projects and shows them on the board with each project's own priorities (read from
  editmeta), a per-project status mapping, a chosen due-date field and a read-only detail
  panel (descriptions and comments rendered from ADF). Boards stay fresh by polling
  recently updated issues and back off on rate limits. A revoked or expired Jira token shows
  a reconnect state instead of an empty board. **Nothing is ever written to Jira.** Creating
  a Jira workspace needs per-workspace storage; under the shared configuration every
  workspace is on the one configured YouTrack server, and the Jira choice explains why it is
  disabled.
- **The Priority Desk ranks Jira issues** (VERM-38). Jira Focus, rank, Why now and
  dismissals are kept in a local Runway metadata database (SQLite), per workspace, because
  they cannot be stored in Jira.
- **Runway snapshots** (VERM-50, VERM-51): **Settings → Advanced → Export Runway snapshot…**
  writes a verified, consistent copy of the whole Runway database, never overwriting a file.
  **Import Runway snapshot…** validates a snapshot, previews it, backs up the current
  database first, then replaces it in one transaction and verifies the result.
- **One active workspace per computer** (VERM-46). The active workspace is stored locally
  rather than in the shared article, so two computers no longer switch each other.
  Switching while the timer is running asks **Stop timer** or **Cancel**.
- **A master plan per workspace, or none** (VERM-48): **Manage workspaces → Master plan…**
  sets a YouTrack article ID for a workspace. Under the shared configuration the global
  `_vermilian-master-plan` is still used.
- **Per-workspace credential references** (VERM-42, VERM-45). Each workspace names the
  credential it uses (`youtrack-1`, `anthropic-1`, `jira-1`, or its own), resolved only on
  the computer it runs on. Under per-workspace storage only the first configured source is
  used, with no fallback to another source, reference or workspace.
- **Per-workspace configuration storage can be activated** from **Settings → Workspace
  storage** (VERM-53, ADR-0011 §11). Activation runs only after an explicit confirmation,
  never on startup or install. It backs up `_vermilian-config` and the Jira profile article
  to a private local file and verifies it, previews the migration, checks that every
  credential reference resolves on this computer, migrates each workspace into its own
  `_vermilian-ws-<id>` article, re-checks that the sources did not change, records a shared
  `_vermilian-storage-activation` marker and only then switches this computer. An unsaved
  change to `_vermilian-config` must first be saved and verified, or activation does not
  start, and edits are paused while it runs. Any failure
  leaves `_vermilian-config` in use and unchanged. Other computers join without migrating
  again.
- **Configuration writes are guarded on every computer.** A computer still on the shared
  configuration stops saving configuration once another computer has activated, and a
  computer on per-workspace storage stops when the activation is retired or replaced. The
  marker is read afresh for every write; nothing cached authorizes one. A
  marker that cannot be read or verified blocks writes rather than guessing. Changes made
  to `_vermilian-config` after activation by Vermilian v1.2.10 or older (which cannot see
  the marker) are detected and shown in Settings.
- **Return to the shared configuration**, allowed only while no configuration has changed
  since activation; otherwise it is refused and nothing changes. The workspace articles
  are always kept. `RUNBOOK.md` documents activation, joining, failure handling, manual
  reconciliation and recovery.

### Changed

- **Stand-ups cover the active workspace only** (VERM-48), under both storage modes. This
  changes the default: stand-ups no longer combine every workspace. Stand-ups are not
  available for Jira workspaces yet.
- **AI features use the active workspace's Anthropic credential** (VERM-47). Under the
  shared configuration that is still the Settings key (`anthropic-1`), so nothing changes for
  an existing install. Under per-workspace storage a workspace with no AI credential selected
  has AI create, recommendations and stand-ups disabled, and the reason is shown.
- With per-workspace storage active, YouTrack issue operations use the active workspace's
  own server and credential reference, and Jira issue listing uses the active Jira
  workspace's reference, with no fallback to the Settings credentials or another
  workspace's. A YouTrack workspace on a different server now shows its board.
- With per-workspace storage active, workspace layout (names, folders, projects), board
  settings and "Not this week" dismissals are saved to the workspace's own article through
  the merge-and-verify write. Removing a workspace from the rail is refused there.
- A refused configuration save shows one short-lived toast instead of stacking persistent
  ones that could cover the top-bar Settings button.

### Removed

- **Cross-workspace stand-up scopes** (VERM-48): the "All workspaces" and "Custom" choices
  and the workspace picker are gone from the stand-up modal, and the `standupScope` setting
  is withdrawn. An older `app-config.json` that still holds it loads normally, and the value
  is ignored.
- The standalone "apply migration" API (`applyWorkspaceMigration`). Migration now runs only
  inside activation; the dry-run preview remains.

### Security

- **Electron 44.3.0 → 44.11.3.** Electron 44.3.0 still trusted a set of compromised
  eMudhra intermediate certificates (GHSA-jr5w-w6x2-84p9), so someone able to intercept
  the connection could impersonate the Jira or Anthropic servers. The update also
  includes the Electron fixes for GHSA-x562-297c-g43g, GHSA-3qxv-5xgr-q7w9 and
  GHSA-h3v5-h239-pg29. Vermilian does not use the features those three affect.
- **Build and test tooling patched.** None of these packages ships inside the packaged
  app, but they run on development machines and in CI:
  - Vite 6.4.3 → 6.4.6, staying on Vite 6. This fixes dev-server advisories, including
    the launch-editor ones.
  - Vitest 5.0.2 → 5.1.0, which brings `@vitest/mocker` 5.1.0.
  - Raised dependency overrides: undici 7.30.1, fast-uri 3.1.9, source-map-js 1.2.2,
    postcss-selector-parser 6.1.5 and zod 4.6.6.

## [1.2.10] - 2026-11-08

### Added

- **Priority Desk**, a new entry above *All tasks* in the left rail that answers one
  question: what should I work on now? It reads across every project in the active
  workspace. YouTrack stays the source of truth, and the desk stores nothing of its own.
  - **Focus, Focus rank and Why now.** A star marks an issue as focused, and a rank of
    1, 2 or 3 gives it a slot. The star is available on table rows, Kanban cards and the
    task detail panel. *Why now* is a short reason shown on the card. Unstarring clears
    the rank but keeps the reason.
  - **No silent replacement.** At most one issue holds each rank in a workspace. Taking a
    rank that is already held asks which issue keeps it. If two issues ever share a rank
    (an edit in the web UI, another machine), a repair banner names both and lets you
    choose. Vermilian never picks a winner on its own.
  - **Now mode** shows up to three cards, Now, Next and Then, with the issue's project,
    parent epic, priority, a blocker warning and the *Why now* note. *Start focus* on the
    Now card starts the existing focus timer. Empty slots stay empty.
  - **Choose next** shows up to seven candidates, earliest due date first, then by
    priority, with filters for status and active epic. A card can be starred, opened or given a rank. *Not this week*
    hides a candidate until the following Monday without changing its YouTrack priority.
  - **Epic context.** Cards show their parent epic and that epic's outcome, read from a
    `_vermilian-master-plan` Knowledge Base article. A banner explains when the outcome
    cannot be found.
  - **Ask for recommendation** (AI). Claude suggests a ranked order for a chosen outcome,
    with its reasoning and dependency readiness. Nothing changes until you choose an
    action, and that action posts an audit comment on the issues it touched.
  - **Daily Review**, a read-only summary: the current focus slots, blocked focused
    work, starred-but-unranked issues, recently completed work, and placeholders for
    agent work.
- **Three new fields: `Issue domain`, `Edit host`, and `Affected host`.** They
  were added to the YouTrack instance on 2026-08-01 and record whose work an
  issue is (`Personal` / `Employer work` / `Client work`), which machine it is
  being worked *from*, and which host it is *about*. All three are single-select
  dropdowns, optional, and hidden board columns by default — they are empty on
  every issue that predates them, since there was no backfill, so showing them
  by default would have added three blank columns. `Issue domain` is offered on
  the create-task form; the two host fields are edit-only.

  `Affected host`'s 21 values mirror the k-fed service catalog's fleet-host
  list. Adding a host to the fleet means adding a value here too.

### Changed

- **Electron 43 to 44**, with routine dependency updates (React, TanStack Query, the
  Anthropic SDK, Vibe, ESLint, Vitest, Playwright).

### Fixed

- **A finished issue kept its Priority Desk slot and rank.** A ranked issue set to `Done`
  stayed on the Now card after a restart, and its old rank raised an "already taken"
  question for an active issue. YouTrack returns resolved issues to the desk's query. The
  desk, *Blocked focused work* and *Needs attention* now skip completed issues. Their
  stored Focus and Focus rank are left as they were, and a reopened issue that collides
  with an active one goes to the repair banner.
- **The task detail panel's star did not change when clicked**, although the board and
  Kanban card did and the change was saved. The panel now refreshes after any star or
  rank change.
- **`Project health` could not be set at all.** The dropdown still offered
  `Yellow`, which was renamed to `Amber` in YouTrack on 2026-08-01 when the
  field adopted standard RAG nomenclature. Selecting it failed with *"An X-type
  entity with the specified name ({1}) was not found"*.
- **The `Status` dropdown had drifted from the live instance.** It offered
  `Working on it`, which is not a real status and failed the same way on write,
  and it was missing `Backlog` and `Scheduled` — both live, both previously
  unreachable from Vermilian. The list now matches the instance's `Statuses`
  bundle exactly, in the same order.

### Security

- Raised dependency floors past published advisories (`brace-expansion`, CVE-2026-69152;
  `fast-uri` 3.1.5; `nanoid` 3.3.18), and cleared 16 of the 18 open Dependabot alerts.

## [1.2.9] - 2026-07-31

### Added

- **"+ Add projects" in the workspace rail.** Until now a project could only be
  put into a workspace by right-clicking it and choosing *Move to workspace* —
  which needs a visible project row to right-click. A newly created workspace
  has none, so there was no way to put anything in it from inside it. The rail
  now has an **+ Add projects** button that opens a picker listing every
  YouTrack project with a checkbox and the workspace it currently belongs to.
  Unchecking a project leaves it unassigned rather than deleting it.

### Changed

- **Deleting a workspace that still holds projects is no longer blocked.** The
  old warning — "Move or remove all projects from X before deleting it" — named
  an action the dialog gave no way to perform, and no *remove projects* control
  existed anywhere in that modal. The delete confirmation now asks where the
  projects should go instead, offering *Unassigned* or any other workspace. The
  projects are never deleted, and the type-the-name confirmation is unchanged.

### Fixed

- **A workspace containing no projects rendered a completely blank left rail,**
  leaving no way to switch back to a workspace that did have projects, and no
  way to reach the workspace switcher, folder controls, or settings gear.
  `ThemeProvider` renders its own wrapping `<div>`, and it was being used
  without a `className`, so an unstyled auto-height element sat between `#root`
  and the app shell — every `height: 100%` below it resolved to `auto`. A
  populated board hid this by supplying its own content height, but an empty
  workspace falls back to the one-line "Select a project" placeholder, which
  collapsed the absolutely positioned rail to 22px.

- The `↑`/`↓` workspace reorder buttons in *Manage workspaces* rendered as thin
  vertical slivers — a 16px-tall button with `font-size: 11px` and
  `line-height: 1` clipped the arrow glyphs' ascender and descender.

## [1.2.8] - 2026-07-30

### Fixed

- **A stale machine could corrupt the shared workspace config for every other
  machine.** Workspace/folder/project-assignment data syncs across machines
  through a YouTrack Knowledge Base Article (`_vermilian-config`). A startup
  race let a machine serve (and later re-save) its local
  `workspace-config.json` cache before that Article finished loading, and
  saving never dropped project ids that no longer exist — so a machine whose
  local cache still held pre-rebuild project ids (YouTrack rebuilds reassign
  ids even when names/short names are unchanged) could push that stale data
  up through an ordinary action like switching workspaces, clobbering the
  correct config every other machine relied on.

  `saveWorkspaceConfig` now prunes any project ids absent from the live
  project list before persisting anywhere (locally, in the Article cache, or
  in the scheduled remote write). `getWorkspaceConfig` now waits (bounded) for
  an in-flight Article load instead of racing it. And Settings → Advanced has
  a new **"Force resync from server"** action to recover a config that's
  already corrupted, without manual API surgery.

### Added

- Settings → Advanced → **"Force resync from server"** — discards the
  cached workspace/project layout and re-fetches it from the YouTrack
  `_vermilian-config` Article, pruning stale project ids in the process.

### Changed

- The e2e suite's packaged-binary path was hardcoded to Linux
  (`out/Vermilian-linux-x64/Vermilian`), so it could only run on FLDW. It now
  resolves per `process.platform`/`process.arch`, and the full suite has been
  verified passing on macOS as well.

## [1.2.7] - 2026-07-29

### Fixed

- **A broken YouTrack connection could leave the app with no way to fix it.**
  The startup check asks only whether a stored token *exists*, never whether it
  works — so after a YouTrack rebuild invalidated the saved token, the app still
  considered itself connected and opened the board instead of Settings. The
  board was then empty, and the sole Settings button lived in the left rail,
  which renders YouTrack-derived data and had itself failed to load. An
  authentication failure removed the only route to fixing authentication, and
  recovery meant deleting the credential file by hand.

  Two escape hatches now exist. A Settings gear sits in the top bar, which
  depends on no remote data and is therefore always reachable. And when the
  projects query fails, a banner appears beneath the top bar naming the actual
  problem — distinguishing a rejected token from an unreachable host or a wrong
  URL — with **Open Settings** and **Retry** buttons.

  Related: `IPC.getProjects` now re-throws a real `Error` carrying the HTTP
  status. It previously let a plain `{ status, message }` object cross the IPC
  boundary, where Electron stringified it to `[object Object]` and the status
  was lost, so the renderer could not tell why a call had failed.

### Changed

- TypeScript 5.9.3 → 6.0.3, and `baseUrl` removed from `app/tsconfig.json`. It
  was set to `"."` with no `paths` mappings, so it resolved nothing; TypeScript
  6 deprecates the option (`TS5101`) and 7 removes it, so deleting it was both a
  valid cleanup and what unblocked the 6.0.3 bump.

- Dependabot no longer proposes TypeScript at or above 6.1.0. That is the
  ceiling of `@typescript-eslint`'s peer range (`>=4.8.4 <6.1.0` on 8.65.0, the
  latest release), and this project now sits at the top of it. The bound is a
  version constraint rather than a major-version ignore on purpose: 6.1.0 is a
  minor bump but already outside the range, so ignoring majors alone would
  still admit a failing update.

## [1.2.6] - 2026-07-29

### Added

- `pnpm typecheck` (`tsc --noEmit`), now a required CI step. Nothing previously
  type-checked this project — Vite/esbuild strips types without verifying them,
  so a plain `const n: number = "str"` passed lint, all 162 unit tests, and a
  full package build. `tsconfig.json` also moves to
  `moduleResolution: "bundler"`; the previous `"node"` setting is the legacy
  Node10 algorithm and cannot read `exports` maps, which produced spurious
  "cannot find module" errors for `@electron/fuses` and `@vitejs/plugin-react`.

### Changed

- TypeScript 5.4.5 → 5.9.3, required for the resolution change above.

### Removed

- `eslint-plugin-import`. Its last release (2.32.0, June 2025) declares an
  ESLint peer range ending at 9, so it was formally unsupported against the
  ESLint 10 this project now runs. Four of its seven enabled rules were
  module-correctness checks the TypeScript compiler performs natively and more
  accurately, and are now covered by `pnpm typecheck`; the remaining three were
  warning-level style heuristics, deliberately dropped rather than carrying an
  unmaintained plugin.

### Fixed

- The first-run settings screen rendered its "Connect your YouTrack instance to
  get started" banner with `type="informative"`, which is not one of the
  `AttentionBox` component's accepted values (`primary`, `positive`, `negative`,
  `warning`, `neutral`), so the banner did not style as intended. Now `primary`.
  This had shipped unnoticed; the new typecheck step is what surfaced it.

## [1.2.5] - 2026-07-29

### Fixed

- The `column widens when right edge dragged right` end-to-end test was flaky.
  It read the column width once, immediately after releasing the mouse — but
  the board clears the live drag width synchronously while persisting the new
  width through an async config mutation, so the header briefly renders back at
  its original width. The single read could land in that window, which is why
  the test passed in isolation and failed only under full-suite load. It now
  polls for the committed width. The neighbouring `40px minimum` test had the
  same race but *false-passed* rather than flaking, because the stale width was
  also above the minimum — it never exercised the clamp, and now does.

## [1.2.4] - 2026-07-29

### Changed

- ESLint 8.57.1 → **10.8.0**, and the lint configuration migrated from
  `.eslintrc.json` to flat config at `app/eslint.config.mjs`. ESLint 10 removed
  eslintrc support outright, so this was a prerequisite rather than a
  preference. The migration was verified rule-for-rule: linting the whole tree
  under both setups produced an identical set of findings, file and line for
  file and line. `pnpm lint` is now plain `eslint .` — the `--ext` flag no
  longer exists, and the config names the TypeScript extensions instead.

### Fixed

- An `eslint-disable-next-line react-hooks/exhaustive-deps` in
  `ProjectBoard.tsx` suppressed nothing. It sat directly above the
  `useCallback`, but the rule reports on the dependency-array line, so the
  warning fired anyway and the directive was dead. Flat config reports unused
  disable directives by default — which is how this surfaced — and the
  directive has been moved to where it actually applies.

## [1.2.3] - 2026-07-28

### Changed

- Electron 42.2.0 → **43.2.0**. This is the runtime the app ships on, so it
  carries the upstream Chromium and Node updates for every platform build.
  Verified with the full end-to-end suite against the packaged binary.

- Updated the UI and API libraries the app ships: `@vibe/core` 4.2.1 → 4.5.3,
  `@vibe/icons` 4.0.0 → 4.1.0, and `@anthropic-ai/sdk` 0.100.0 → 0.115.0.

- Updated development tooling: the Playwright group (`@playwright/test` and
  `playwright-core`, which must move together) to 1.62.0, and
  `@tanstack/react-query-devtools` to 5.101.4.

- Dependabot no longer proposes `vite` major bumps. The `vite` version is fixed
  by an `overrides:` entry in `app/pnpm-workspace.yaml`, which wins over the
  declared dependency range — so a bump of the `devDependencies` entry alone
  resolves to the old version, passes CI, and leaves `package.json` disagreeing
  with the installed tree. A genuine vite upgrade means editing the override,
  lifting the `@vitejs/plugin-react` ignore, and checking
  `@electron-forge/plugin-vite` (whose vite peer is `^5.0.12`).

### Security

- Raised the `postcss` override floor to `^8.5.18`, clearing the two remaining
  high-severity Dependabot advisories on `main`. As with the other overrides,
  `postcss` is build tooling and does not ship in the packaged app — Electron
  Forge bundles only `dependencies`.

## [1.2.2] - 2026-07-28

### Added

- Every GitHub Release now includes a `checksums.txt` — a SHA-256 manifest of
  all release assets — so downloads can be verified with
  `sha256sum -c checksums.txt`. Generated and uploaded by the release workflow's
  `channels` job after all platform artifacts are built.

- A `CI` workflow runs `pnpm lint`, `pnpm test`, and `pnpm package` on every
  pull request into `main` and on `main` after merge. Previously the only
  workflow fired on release tags, so pull requests carried no status checks at
  all. The `package` step is the important one: the two dependency bumps that
  broke `main` on 2026-07-27 both passed lint and all 162 unit tests, and only
  a real build caught them.

- `react-hooks/rules-of-hooks` (error) and `react-hooks/exhaustive-deps`
  (warning) are now enforced, via a new `eslint-plugin-react-hooks`
  dev-dependency. Two `eslint-disable react-hooks/exhaustive-deps` comments
  already in the tree had never done anything, because the plugin providing the
  rule was never installed. The plugin's own `recommended` preset is
  deliberately not used — v7 folded in the React Compiler rule set, which
  errors on 14 existing call sites; adopting those belongs in its own change.

### Changed

- GitHub Release bodies now contain this file's section for the released
  version, extracted by the release workflow, instead of the generic
  "Automated release vX.Y.Z. See CHANGELOG.md for details." pointer. Releases
  published before this change were backfilled the same way. If a tag has no
  matching `CHANGELOG.md` section, the workflow falls back to a link.

- Dependabot now groups packages that must move in lockstep — `@typescript-eslint/*`,
  `@electron-forge/*`, React and its type packages, Playwright, and `@dnd-kit/*` —
  and its open-PR limit is raised from the default 5 to 10. It is also pinned
  off `@vitejs/plugin-react` 6.x and above until this project moves to vite 8.

### Removed

- Dead code in `WorkspaceBoard.tsx`: an unused `useRef` import and an unused
  `projectPrefix()` helper.

### Fixed

- `pnpm package` failed on `main`, which would have made the next release tag
  fail every platform build. `@vitejs/plugin-react` had been bumped to 6.0.4,
  which requires `vite ^8.0.0`, while this project is on `vite` 6.4.3; the
  plugin imports `vite/internal`, a subpath vite 6 does not export. Pinned to
  `@vitejs/plugin-react` 5.2.0 — the newest release whose vite peer range still
  covers 6 (`^4.2 || ^5 || ^6 || ^7 || ^8`) — restoring the packaged build.

- `pnpm lint` failed on `main`: `@typescript-eslint/eslint-plugin` had been
  bumped to 8.65.0 while `@typescript-eslint/parser` stayed on 5.62.0. The two
  share a major line and cannot be mixed. Bumped the parser to 8.65.0 to match.
  typescript-eslint v8 also promoted `no-unused-vars` to an error in its
  `recommended` config with no default ignore pattern, so the rule is now
  configured to honour this codebase's existing leading-underscore convention
  for deliberately-unused bindings.

## [1.2.1] - 2026-07-23

### Fixed

- The top-bar issue search is no longer disabled (with a "blocked"/not-allowed
  cursor) on the All-tasks / workspace view. When no single project is selected
  it now searches across every project in the active workspace; when a project
  is selected it stays scoped to that project. The `searchIssues` IPC now takes
  a list of project short names, and the query builder joins them
  (`project: {A},{B} <terms>`).

### Security

- Upgraded `vite` 5.4.21 → 6.4.3 and pinned `esbuild` ≥ 0.25.0 via
  `pnpm-workspace.yaml` overrides, clearing the four remaining Dependabot
  advisories: vite GHSA-fx2h-pf6j-xcff (high, `server.fs.deny` bypass),
  GHSA-v6wh-96g9-6wx3, GHSA-4w7w-66w2-5vf9, and esbuild GHSA-67mh-4wv8-2f99.
  All four were dev-toolchain only and never shipped in the packaged app
  (Electron Forge bundles only `dependencies`). `pnpm audit` is now clean.
  Verified with a full `electron-forge package` build — `@electron-forge/plugin-vite@7.11`
  has no vite peer/dep pin and `@vitejs/plugin-react@4.7` supports vite 6.

## [1.2.0] - 2026-07-23

### Added

- Issue search in the top bar, scoped to the active project. Typing debounced
  free-text terms queries YouTrack (`project: <shortName> <terms>`, capped at 50
  matches) and shows a results dropdown; selecting a result opens the issue in
  the detail panel. Handles the empty-query, no-results, and API-failure states,
  and disables with a "Select a project to search" hint when no project is
  active. YouTrack remains the source of truth — no local index. Backed by the
  e2e fake YouTrack (substring match on summary / readable id) so the flow is
  testable without network calls. New `youtrack:searchIssues` IPC channel; pure
  query builder in `shared/search.ts` with unit tests plus an e2e flow spec.

## [1.1.3] - 2026-07-23

### Security

- Pinned patched versions of two more vulnerable transitive dev-toolchain
  dependencies via `pnpm-workspace.yaml` overrides: `fast-uri` 3.1.2→3.1.4 (host
  confusion via backslash authority delimiter / failed IDN canonicalization,
  GHSA-v2hh-gcrm-f6hx, GHSA-4c8g-83qw-93j6) and `brace-expansion` 1.1.14→1.1.16
  and 2.1.0→2.1.2 (exponential-time ReDoS on consecutive non-expanding `{}`
  groups, GHSA-3jxr-9vmj-r5cp). Neither ships in the packaged app — both are
  deep build/lint tooling transitives. The remaining open advisories are all in
  the vite tree and require the deferred vite 5→6 major upgrade.

## [1.1.2] - 2026-07-23

### Security

- Pinned patched versions of vulnerable transitive dev-toolchain dependencies
  via `pnpm-workspace.yaml` overrides: `tar` 6.2.1→7.5.21 (node-tar path/hardlink
  traversal advisories), `undici` 7.25.0→7.28.0, `tmp` 0.0.33→0.2.7, `js-yaml`
  4.1.1→4.3.0, `@babel/core` 7.29.0→7.29.7, and deduped `postcss` to 8.5.15.
  This clears 20 Dependabot alerts (including the two critical vitest UI RCE
  alerts, already resolved by the 3.2.7 bump). None of these packages ship in
  the packaged app — Electron Forge bundles only `dependencies`, and all of the
  above are build/test/CLI tooling. The `electron-forge package` build
  (including native-dependency rebuild) was verified against the bumped `tar`.
  The remaining vite-tree advisories require a vite 5→6 major upgrade and are
  deferred to a separate change.

## [1.1.1] - 2026-07-23

### Added

- The application version is now shown in the top bar, immediately to the left
  of the Exit button (e.g. `v1.1.1`). It is sourced from `package.json` at build
  time, so it always matches the released tag.

## [1.1.0] - 2026-07-22

### Added

- Field-definition registry (`src/shared/fields.ts`) as the single source of
  truth for every known YouTrack custom field, replacing eight independently
  hand-maintained lists.
- 13 new YouTrack custom fields: Ghostty tab name, Repo URL, Working branch,
  Tracking file URL, TODO file URL, Project health, Progress percent, Next
  status due, Reporting cadence, Base branch, Pull request URL, Artifact URL,
  and Last reported commit. All are hidden by default; only Repo URL is
  creatable from the new-task form.
- A `number` field editor (0–100, clamped on commit) for Progress percent,
  backed by a new `integer` wire kind for raw-numeric custom fields.

### Fixed

- Category and Notes custom fields were declared with the wrong YouTrack
  `$type` (`SingleEnumIssueCustomField`/`TextIssueCustomField` instead of
  `StateIssueCustomField`/`SimpleIssueCustomField`), which broke writes to
  those two fields.
- Assignee was missing from the field type map entirely, so patching it threw
  "Unknown field".
- Knowledge Base article creation now sends the required `project` field. On
  YouTrack 2026.2 every article must belong to a project; the previous
  `{summary, content}`-only request returned `400 Article.project-is-invalid`
  (surfaced as the "Could not sync configuration — retrying." toast).

### Changed

- Renamed the `trackingLink` field to `relatedLink` throughout (key, YouTrack
  lookup, and UI label) to match the "Related link" rename on the YouTrack
  instance.

## [1.0.8] - 2026-07-17

### Added

- CI release workflow now builds an arm64 Linux AppImage (on `ubuntu-24.04-arm`)
  alongside the existing release targets.

## [1.0.7] - 2026-06-25

### Fixed

- When `safeStorage` encryption is completely unavailable (e.g. macOS 26 /
  Tahoe where Electron's keychain integration may fail entirely), `saveSecret`
  now falls back to a plain-text file with owner-only permissions (`0o600`) in
  the app data folder. The save succeeds and a warning toast informs the user
  that encryption was unavailable. Previously the save returned `{ ok: false }`
  and the token was never written, blocking first-run configuration.
- `loadSecret` now checks the plain-text fallback file when the encrypted blob
  is absent or unreadable, so tokens survive across restarts.

## [1.0.6] - 2026-06-25

### Fixed

- `saveSecret` no longer bails out early on macOS when
  `safeStorage.isEncryptionAvailable()` returns `false`. On macOS 26 (Tahoe)
  the API can incorrectly return `false` even though `encryptString()` still
  succeeds; the early-exit check meant tokens pasted into Source 3 were never
  written and the "Credentials not saved" error was shown on every Save. The
  guard is now Linux-only (where no keyring daemon genuinely prevents
  encryption). The existing try/catch handles failures on all platforms.

## [1.0.5] - 2026-06-25

### Fixed

- `saveSecret` in `credentials.ts` now catches exceptions from
  `safeStorage.encryptString()` and returns `{ ok: false }` instead of
  propagating. On macOS 26 (Tahoe) and unsigned dev builds, Keychain access can
  be denied at the call site even when `isEncryptionAvailable()` returns true;
  the unhandled exception was silently aborting `handleSave` in the renderer,
  leaving the Save button in a stuck loading state so the user would force-quit
  before the token was written.
- `handleSave` in `SettingsView.tsx` now wraps all IPC calls in a try-catch so
  any unexpected rejection surfaces as a visible error banner rather than
  silently breaking the save flow.
- Updated the "credentials not saved" error message to mention both macOS
  Keychain and Linux keyring — the old message only mentioned Linux tools.

## [1.0.4] - 2026-06-24

### Fixed

- Query keys used by `useConfig()` and `useCredentialStatus()` are now exported
  constants (`CONFIG_QUERY_KEY`, `CRED_STATUS_QUERY_KEY`) in `settings/api.ts`.
  `SettingsView` imports and uses the same constants for `invalidateQueries`,
  eliminating any risk of future key drift. Unit tests added to lock the values.

### Added

- `e2e/first-run.spec.ts`: Playwright tests covering the unconfigured first-run
  flow — settings screen appears automatically, Cancel is absent, and Save with
  a YouTrack URL navigates to the main board.
- `VERMILIAN_E2E_UNCONFIGURED=1` env flag for e2e tests that need to exercise
  the app in an unconfigured state without the normal URL seed.
- `CLAUDE.md` at project root documenting the release checklist, testing
  requirements, and query-key conventions.

## [1.0.3] - 2026-06-24

### Fixed

- Saving credentials on first-run now correctly returns to the main app.
  `App.tsx` was registering its own React Query entries under different keys
  (`['appConfig']`, `['credentialStatus']`) than the ones `SettingsView`
  invalidated on save (`['config']`, `['cred-status']`). The mismatch meant
  the `connected` flag never updated after save, leaving the settings screen
  open until the 60-second stale timer expired. `App.tsx` now consumes the
  shared `useConfig()` / `useCredentialStatus()` hooks so all components
  share the same cache entries.

## [1.0.2] - 2026-06-24

### Fixed

- First-run settings screen now shows an informative banner explaining that a
  YouTrack URL and token are required to get started, so it is clear why
  Settings opened automatically on launch.
- The quit button in the settings footer is labelled "Quit Vermilian" when the
  app is unconfigured, distinguishing it from "Cancel" (close Settings) and
  avoiding confusion with a standard dialog dismiss action.
- Saving credentials on first run now always dismisses the Settings screen
  immediately rather than waiting for a background query refetch.

## [1.0.1] - 2026-06-24

### Fixed

- Packaged app crashed on launch with "Failed to load image from path
  `.../app.asar/build/icon.png`". The icon file was not bundled inside the asar.
  `build/icon.png` is now shipped as an `extraResource` (copied to
  `Contents/Resources/` alongside the asar) and the `BrowserWindow` icon path
  uses `process.resourcesPath` to find it at runtime.
- Removed a redundant `app.dock.setIcon()` call; macOS uses the bundled
  `.icns` automatically and the programmatic call referenced the same missing
  path.

## [1.0.0] - 2026-06-24

First public release. Vermilian is feature-complete against its specification.

### Added

- monday.com-style task board (table + Kanban) with grouping, filtering, and sorting.
- Task detail panel with inline field editing.
- Pomodoro focus timer: state machine, focus-mode lock, quit protection,
  crash-recovery checkpointing, and an automatic YouTrack worklog on stop.
- Layered credential sources — read the YouTrack token from a shell command,
  a file path, or the OS keyring.
- Light and dark themes.
- AI and daily stand-up flows.
- Distribution: Linux x86_64 AppImage, Apple Silicon macOS `.dmg` (Homebrew Cask),
  and a Windows Squirrel installer (Scoop), published from a tag-driven GitHub
  Actions release workflow. Intel macOS and arm64 Linux build from source.

### Notes

- The macOS `.dmg` is not yet notarized with an Apple Developer ID. Gatekeeper
  warns on first launch; the Homebrew Cask clears the quarantine flag, or run
  `xattr -dr com.apple.quarantine /Applications/Vermilian.app` for the manual `.dmg`.

[Unreleased]: https://github.com/kevinpinscoe/vermilian/compare/v1.9.0...HEAD
[1.9.0]: https://github.com/kevinpinscoe/vermilian/compare/v1.8.2...v1.9.0
[1.8.2]: https://github.com/kevinpinscoe/vermilian/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/kevinpinscoe/vermilian/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/kevinpinscoe/vermilian/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/kevinpinscoe/vermilian/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.6.0
[1.5.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.5.0
[1.4.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.4.0
[1.3.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.3.0
[1.2.10]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.10
[1.2.9]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.9
[1.2.8]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.8
[1.2.7]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.7
[1.2.6]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.6
[1.2.5]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.5
[1.2.4]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.4
[1.2.3]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.3
[1.2.2]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.2
[1.2.1]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.1
[1.2.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.2.0
[1.1.3]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.1.3
[1.1.2]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.1.2
[1.1.1]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.1.1
[1.1.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.1.0
[1.0.4]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.0.4
[1.0.3]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.0.3
[1.0.2]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.0.2
[1.0.1]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.0.1
[1.0.0]: https://github.com/kevinpinscoe/vermilian/releases/tag/v1.0.0
