# ADR-0015: Machine-local workspaces

Date: 2026-12-10
Status: Accepted (2026-12-10, [VERM-234](https://youtrack.kevininscoe.com/issue/VERM-234))

Supersedes in part: [ADR-0011](0011-workspace-isolation-and-tracker-providers.md) and
[ADR-0013](0013-non-exclusive-project-membership.md). Amends
[ADR-0012](0012-workspace-runways.md) (Runway schema 3). Records the approved amendment to
[ADR-0014](0014-local-storage-policy.md) (local storage policy). Target release: **Vermilian v2.0.0**.

**Nothing in this ADR is implemented yet.** It is delivered by the children of VERM-234 in the
order given in *Implementation roadmap* below. Until a computer migrates, it keeps working exactly
as v1.x does today.

## Context

ADR-0011 §4 keeps workspace configuration in YouTrack Knowledge Base articles
(`_vermilian-config`, or one `_vermilian-ws-<id>` article per workspace) so that it "follows the
workspace to every machine". ADR-0013 then added non-exclusive project membership on top of those
shared articles, with a storage marker, membership records and field-by-field protection, because
YouTrack has no conditional (compare-and-swap) article writes and two computers editing the same
articles can silently overwrite each other.

The user does not want workspace configuration shared between computers. A workspace should stay
on the computer that created it and move to another computer only when the user deliberately
exports and imports it. Making two computers safe on the same articles would have cost a large
amount of concurrency machinery (estimated 35–42 hours) to solve a sharing problem nobody wants.

What the code does today (v1.9.0):

- Workspace identity, folders and memberships (`folders[].projectIds`), board settings, status
  mappings, Jira board and hidden-status settings, prerequisite link types, YouTrack "Not this
  week" dismissals, backend and connection, credential reference names and the master-plan
  pointer are stored in the configuration articles, read with the configuration token.
- The active workspace, the storage mode (`workspace-storage.json`), the Runway
  (`runway-metadata.sqlite`), per-workspace preferences and credential secrets are already local.
- About 4,700 lines of non-test code and 30 storage-mode branches in `main/ipc.ts` assume
  cross-machine sharing. ADR-0013's membership records were never built.

## Options considered

| Option | Pros | Cons |
|--------|------|------|
| Keep shared configuration and finish cross-machine membership | No migration | It is the unwanted behaviour; large concurrency cost with residual risk |
| **Machine-local workspaces with deliberate export and import** | Matches the requirement; removes the concurrency problem; simpler | One-time migration per computer; workspaces diverge between computers by design |
| Machine-local, with opt-in sharing per workspace | Flexible | Keeps all of the first option's machinery for one path |

## Decision

The second option. D1–D14 below.

### D1. Tracker data versus machine-local configuration

**Tracker data** stays in YouTrack and Jira, reachable from any computer with valid credentials,
and is never copied into workspace configuration: issues and all their fields (including Focus,
Focus rank and Why now), projects, the master-plan article's text, links and comments.

**Workspace configuration is machine-local:** identity, name and order; folders and project
memberships; board settings, mappings, Jira board and hidden-status settings; YouTrack dismissals;
backend and connection details; credential reference names; the master-plan pointer. The active
workspace, the Runway, Jira Desk data, per-workspace preferences, credential sources and secrets
stay local, as now.

### D2. Storage

Workspace configuration lives in `vermilian-state.sqlite` (the state database of ADR-0014), with no
intermediate JSON storage:

- a `workspace` table: `id`, `document` (the existing workspace document, validated by
  `workspaceSchema.ts`, including secret-shaped-value rejection and unknown-field preservation),
  `revision`, `state` (`ready`, `importing`, `migrating`, `quarantined`), `origin_operation_id`,
  `updated_at`;
- a `workspace_dismissal` table for YouTrack dismissals;
- a `quarantined_workspace` table for documents that fail validation.

The state database's safeguards apply: `application_id` and `user_version`, WAL with
`synchronous=FULL`, verified backups, preservation of a damaged database, fail-closed open.

### D3. Identity

Workspace IDs stay `ws-` plus 12 hex digits and are preserved by migration and by import (unless
the user chooses *Import as new*). Runway rows, filters and sorts stay keyed by the same ID. Each
installation has a random installation ID in the state database; it records origin only and never
controls access.

### D4. Project membership on one computer

A project may belong to any number of compatible workspaces on the same computer (same tracker kind
and the same server or site). Membership identity is (tracker kind, server or site identity,
project internal ID). Short names and keys are display and re-resolution hints only and never
establish a membership on their own. Add and remove touch only the named workspace; move is
explicit; deleting a workspace removes only its own memberships; Focus stays on the ticket;
duplicate Desk slots show as conflicts. After migration there is no storage marker, no
membership-record article and no exclusive mode.

### D5. Credentials, and what is never exported

Workspaces store and export credential **reference names**, with the tracker identity each is meant
for (kind, server URL or Jira site and cloudId). **Never exported:** secrets; safeStorage blobs or
their locations; executable credential-source configuration (commands and arguments); credential
file paths; OpenBao addresses, paths, scopes and role names; any machine-specific secret location.
Export and import both run the secret-shaped-value scan and refuse on a match.

On import, each reference is resolved on the importing computer and classified as *resolved*
(authenticates against the intended tracker), *unresolved* (no source here), *permission denied*
or *tracker unavailable*. Only *resolved* allows the workspace's project data to be read; the
other three are shown as such and never as an empty workspace.

### D6. Export

A deliberate, single-workspace action, written only where the user chooses:
`<name>.vermilian-workspace.json`, `format: vermilian-workspace/1`, containing provenance
(`exported_by`, `installation_id`, `exported_at`, `app_version`), the workspace document with each
membership's tracker kind, server identity, internal ID and short name or key, its Runway rows
(tickets, sections, notes, Jira entries and dismissals), its YouTrack dismissals and its
per-workspace preferences (host filter, sorts, default assignees). D5's exclusions apply.

**Consistency.** A shared timestamp does not make reads of separate stores consistent. Every local
write (workspace store, Runway database, configuration) passes through one in-process application
write gate in the single main process. The export takes the gate, reads every store from that one
quiescent state, records the workspace revision and an application-level change generation kept by
the gate, compares them before releasing the gate, and refuses a mixed result. SQLite's
`PRAGMA data_version` is not relied on alone: it does not see writes made through the same
connection. The file is written after the gate is released. An export is refused while the
workspace is locked by an unfinished operation (D13). No cross-process or distributed
synchronization is introduced.

### D7. Import

A coordinated multi-store operation (D13): stage the file and record its SHA-256; validate format,
schema and secrets (a newer format version is refused); preview the ID and collision status,
memberships re-resolved against this computer's connections (D14), credential status per
reference (D5), Runway and preference sizes, and what would be replaced; confirm; apply as a
journaled operation; verify.

- **Collision:** an unused ID is kept. A used ID offers **Replace this computer's copy** (backed up
  and locked first) or **Import as a new workspace** (new ID).
- **Stale preview:** the destination workspace's revision is recorded by the preview and
  revalidated immediately before applying. A Replace whose destination changed since the preview
  is refused and a refreshed preview is required; intervening changes are never overwritten.
- Import never changes the active workspace unless the user chooses to, and never touches another
  workspace's data.

### D8. Migration from configuration articles (once per computer)

**Workspace storage ▸ Move workspaces to this computer** runs as a coordinated operation (D13).

1. **Preflight** refuses, changing nothing, while a timer recovery file or a held or uncertain
   worklog exists, while the journal is unhealthy, when the verified pre-migration backup cannot be
   made, or when the configuration tracker cannot be read.
2. **Source snapshot and backup.** Every configuration article and the marker, with every local
   file (`app-config.json`, `workspace-storage.json`, `active-workspace.json`, verified copies of
   `runway-metadata.sqlite` and `vermilian-state.sqlite`), are written to a verified backup set: this
   computer's **migration source**. Migration applies from this snapshot, never from a second live
   read, so what is previewed is what is applied.
3. **Preview — a deliberate human decision.** Every discovered workspace is listed, including those
   not preselected and those that fail validation, each with: name and ID; backend and connection;
   credential status, shown separately from the project count (which comes from the stored
   document), so an unresolved credential never looks like an empty workspace; local data on this
   computer (Runway rows, Jira Desk entries and dismissals, YouTrack dismissals, preferences); why
   it is or is not preselected ("active on this computer", "has Runway rows here", "has preferences
   here", "no local use found on this computer"); its validation result.
4. **Selection rules.**
   - The active workspace is always selected, with its ID and active status preserved.
   - **If the active workspace fails validation, migration stops before applying anything.** The
     computer stays in its current mode with its current configuration and active workspace. The
     preview explains the failure and offers two paths: repair the workspace in the current
     (article-based) settings, or deliberately make another workspace active; then run migration
     again. Vermilian never selects a replacement active workspace itself, never discards the active
     workspace, and never continues with an incomplete migration.
   - The user ticks or unticks the rest. Pre-selection is "used on this computer" only — never "all
     of a single-computer user's workspaces"; **Select all** is offered as a deliberate choice.
     Unselected workspaces stay importable later (D9), and their local Runway rows and preferences
     are kept and reattached on that import.
   - Other invalid documents cannot be selected; they are kept verbatim in the migration source and
     in `quarantined_workspace`, with the validation error, and their local rows are kept.
   - Nothing is silently dropped: the preview and the report count *selected*, *not selected
     (preserved)* and *invalid (quarantined)*.
5. **Apply.** Selected workspaces are written in the `migrating` state with IDs and memberships
   unchanged, dismissals copied, each verified against the snapshot. The commit point is last: an
   atomic replacement of `workspace-storage.json` (temporary file, fsync, rename, directory fsync)
   with `schema: 2`, `mode: "machine-local"`, the minimum compatible build and the operation ID.
   Then the workspaces become `ready` and the operation `completed`.
6. Migration never deletes or rewrites a configuration article and writes nothing to the tracker.

### D9. Legacy configuration articles and the transition

Three states that need not be identical: each computer's **migration source** (taken when that
computer migrates; a later computer's may include edits it made in between) and the **final legacy
archive**.

- A migrated computer neither reads nor writes configuration articles, except through **Import
  from old shared configuration…**, a read-only, previewed import that shows each article's
  last-change stamp.
- A computer that has not migrated keeps using the articles on its current build and is then their
  only editor. **Only one computer edits shared workspace configuration at a time** until every
  computer has migrated.
- Builds from v1.3.0 read the new `workspace-storage.json` as unreadable ("corrupt"): they refuse
  every configuration write and refuse activation, joining and return to legacy storage, which are
  the only paths that write that file. They neither reset the file nor fall back to writable legacy
  storage. They can still read the articles. This is proved against packaged builds before the
  first migration (VERM-249).
- **Retirement**, after every computer has migrated, is a separate step under separate
  authorization: a verified export of every configuration article and the marker (the final
  archive), then the marker raised to schema 3 (`state: retired`). Builds from v1.3.0 refuse
  configuration writes under an unknown marker schema; this is proved against packaged older builds
  before authorization is requested (VERM-262). Builds older than v1.3.0 never read the marker;
  that residual risk is documented, and such builds are retired from normal use.
- The marker change is the only article write in this design. No workspace article is ever deleted
  or rewritten; deletion would need its own decision.

### D10. Backup, recovery and rollback compatibility

Required, implemented and tested **before the first live migration**:

1. **Verified pre-migration backups** (D8 step 2), durably published (fsync, atomic rename,
   read-back).
2. **Restore to before migration**: puts back `workspace-storage.json`, `active-workspace.json`,
   `app-config.json`, `runway-metadata.sqlite` and `vermilian-state.sqlite` from the migration
   source, refusing while any held or uncertain worklog exists. Proved in isolated end-to-end tests,
   then rehearsed on a sandbox copy of real application data (never the live directory) under
   separate authorization.
3. **Minimum compatible build**, recorded in `workspace-storage.json` and the state database; a
   build refuses data marked with a higher minimum.
4. **Older builds launched directly** (not only through scripts): configuration writes are blocked
   by the storage-file guard (D9); the Runway database moves to schema 3 (D13's step-marker table),
   so older builds refuse to open it (`newer-schema`) without resetting, deleting or repairing it.
   **These guards protect local data only.** An older build can still do anything that is tracker
   data, including submitting worklogs; builds that predate the held-time fixes (VERM-206/207)
   can re-send held time by themselves.
5. **Older builds are retired from normal use** before each computer migrates: an inventory finds
   every build, whether it predates the held-time fixes, whether it is schema-compatible, and every
   launcher target (desktop launchers, symbolic links, application shortcuts, rollback-script
   targets); a compatible recovery build is verified; a human-executed procedure moves incompatible
   builds to an archive directory outside every launcher path, keeping their checksums. Historical
   artifacts are preserved; nothing is deleted.
6. **Rollback checks.** *App-only rollback* (keep data, older build) is refused below the minimum
   build. *Data-restoring rollback* (older build plus historical data) is allowed only after
   verifying the backup, the current timer and recovery state, the timer and recovery state inside
   the backup, and the worklogs submitted after the backup was taken (listed from the trackers and
   confirmed by the user), and after any uncertainty is reconciled. **Restoring local data never
   reverses a worklog already submitted to the tracker.** Existing held-time and worklog protections
   (VERM-205, VERM-206, VERM-207) are kept unchanged.

After migration the local store gets the state database's daily and boundary backups, and every
destructive local action (import Replace, workspace delete, restore) takes a verified boundary
backup first.

### D11. Alignment with the local storage policy (ADR-0014)

The workspace store and the operation journal share `vermilian-state.sqlite`. **Approved amendment
to ADR-0014:** "cross-computer sharing continues through the tracker APIs (configuration articles,
membership records)" becomes "**workspace configuration moves between computers only by explicit
export and import; tracker data is reached through the tracker APIs**". [ADR-0014](0014-local-storage-policy.md)
(VERM-172) carries this text. Health checks are retargeted: configuration-article checks
shrink to the master-plan article and the legacy archive, and membership checks become local-store
and coordinated-operation checks.

### D12. Preventing accidental cross-machine synchronization

No configuration read or write against a tracker after migration, except the explicit legacy
import and the separately authorized retirement step; no automatic import, polling or linked
exports. Live databases are never file-synced (cloud drives, Syncthing, rsync); finished exports
and closed verified backups may be copied. One Vermilian process per data directory. A state
database restored on another computer is detected by its installation ID; its unfinished
operations are quarantined and its workspaces are shown for confirmation before use. Such a restore
is last-resort disaster recovery only, through the recovery interface ADR-0014 §2 requires
(explicit selection and preview, verification, the destination's state preserved first, credential
references validated on the destination, human confirmation); it is never a way to move
workspaces. The
whole-database Runway snapshot (ADR-0012) still moves Runway rows only, never configuration.

### D13. Cross-store integrity: atomic transactions versus coordinated operations

**Atomic:** one SQLite transaction in `vermilian-state.sqlite` (workspace and journal rows commit
together); one SQLite transaction in `runway-metadata.sqlite`; one atomic replacement of each JSON
file.

**Not atomic:** an operation spanning these stores. **No cross-database atomicity is claimed.**
Attaching both databases to one connection would not help: in WAL mode SQLite keeps a multi-file
transaction atomic for each file separately, not across files. Multi-store operations are instead
**coordinated and recoverable** through the operation journal.

**Coordinated operations:** migration, import (new and Replace), workspace deletion,
multi-workspace membership operations (move, add or remove across several workspaces) and
import-time project association (VERM-133). A single-workspace, single-store edit is an ordinary
transaction.

1. **Intent, affected set and before-images, in one state-database transaction:** kind, staged
   input hash, ordered steps (one per store); the **affected set** (every workspace whose state the
   operation may change); checksummed **before-images** for every affected workspace (document and
   revision with its memberships, dismissals, Runway rows, sections and notes, and the previous value
   of every per-workspace preference key the operation will touch, including "absent");
   **after-images** of what each step will write; a `workspace_lock` row per affected workspace;
   the backups it will take. Then a durable boundary backup of the state database and a verified
   Runway backup are published and recorded; they are protected from retention while the operation
   is unfinished. If any of this cannot be written and verified, nothing starts.
2. **Each step is atomic, idempotent and self-evidencing.** State steps commit their rows (with
   `origin_operation_id`) and their step status together. Runway steps commit their rows and an
   `operation_step_marker` row together. Preference steps write the after-image values in one atomic
   file replacement, proved applied by comparison with the after-image. Every marker and step record
   is keyed by operation, recovery action and step, so a later recovery action never mistakes an
   earlier action's marker for its own.
3. **Isolation.** From the intent until reconciliation, every affected workspace is locked. All
   local write paths check the lock inside the write gate and refuse, naming the operation. Existing
   workspaces are shown read-only ("being changed" or "awaiting recovery"); new ones (`importing`,
   `migrating`) are hidden, not activatable and not exportable. Export, another coordinated operation
   on the same workspace and Runway snapshot import are refused while an affected lock exists.
   Tracker reads and tracker-data work continue. **When the state database or journal integrity
   cannot be established, lock state is unknown and an unreadable lock counts as held:** read-only
   access continues where possible, and a local write (an ordinary Runway edit included) is allowed
   only when Vermilian can independently establish that the workspace is unlocked and the write
   cannot interfere with an unfinished coordinated operation; otherwise it is refused (ADR-0014 §5).
   Locks are never bypassed because the journal is damaged or unavailable.
4. **Finish:** new workspaces become `ready`, the locks are deleted and the operation becomes
   `completed`, in one transaction.
5. **Detection:** at startup, before any workspace is shown, unfinished operations and unfinished
   recovery actions are listed and every step's evidence is checked. Locks stay in force.
6. **Recovery is the user's decision; nothing uncertain is replayed automatically.**

   | Action | Offered only when | Effect |
   |---|---|---|
   | **Complete** | the staged input matches its hash, the after-images and step evidence verify, and the before-images verify | applies only steps without evidence, checked against their markers |
   | **Discard** | the before-images verify, and any backup it would read from verifies | restores every affected store for every affected workspace from the before-images (documents and memberships, Runway rows, sections and notes, previous preference values or their absence, dismissals) and removes workspaces the operation created |
   | **Leave unresolved** | always | keeps the locks, reports the problem, raises a health finding |

   Compensation restores only the affected state: an item is restored only if it still equals the
   operation's after-image (or its before-image, where that step never applied). If an item changed
   since, Discard stops before changing anything and shows the conflict. **A known-invalid backup is
   never restored**; when neither Complete nor Discard has verified prerequisites, only Leave
   unresolved is offered, with the failed evidence named.
7. **Recovery actions are recoverable.** The chosen action is committed to the journal, with its own
   ordered steps, before any step runs. If it is interrupted, startup shows it again with its
   progress; the user confirms continuing it, or switches between Complete and Discard while their
   prerequisites still verify. The before-images make either direction possible from any
   intermediate state.
8. **No duplicates:** workspace IDs are primary keys, memberships are sets, Runway rows have
   composite primary keys, and every step checks its marker first.

**Migration specifically:** the commit point is the `workspace-storage.json` replacement. A crash
before it leaves the computer in its old mode, with recovery offered; a crash after it is verified
against the snapshot, not replayed. **Import-time project association (VERM-133):** the membership
step records provenance in `membership_provenance`, and compensation removes only memberships whose
provenance is that operation and that are unchanged since.

Remaining exposure: storage that acknowledges an fsync it did not perform, and a crash between a
preference file replacement and its journal record (detected by the after-image comparison). The
recorded backups cover the first.

### D14. Credential and tracker isolation (before migration or import)

- Tracker caches (issue lists, project lists, field values, Jira providers) are keyed by tracker
  kind, server or site identity, credential reference and fingerprint, and workspace ID; cached
  data never crosses a connection or credential boundary, and a changed credential invalidates or
  isolates it.
- A tracker read failing because of an unresolved credential, insufficient permission or an
  unavailable tracker returns a typed error, never an empty list; the interface shows the reason.
- Memberships and imported references resolve only against the intended tracker instance. When
  the importing computer's connection points at a different server, a short-name match is a
  suggestion needing explicit confirmation; short names alone never authorize cross-instance
  association. A same-named credential reference bound to a different server is reported as a
  mismatch and not used.

## Relationship to earlier ADRs

**ADR-0011** (superseded in part): kept — §1 the workspace as isolation boundary, §2 only the
active workspace operates, §3 tracker providers, §5 credential references (extended to exports),
§7 portable snapshots, §8 data minimization, §9 stand-ups and the master-plan article, §10 generic
public code. Amended — §6 (YouTrack dismissals move to the local store). Superseded — §4
(configuration articles that follow the workspace to every machine), §11 (migration at
activation), and "machines should be upgraded together".

**ADR-0013** (superseded in part): kept — §1 non-exclusive membership (on one computer), §2's
single set of workspace- and connection-scoped operations, caches and settings, and §7 (Focus stays
on the ticket; duplicate slots are conflicts). Superseded — §3 (per-workspace storage required),
§4 (schema-2 marker and controlled enablement), §4a (concurrency options C1 and C2), §4b
(membership records), §4c (field-by-field protection), §5 (migration to records) and §6 (return to
exclusive membership). §8's limits on cross-article atomicity are moot; D13 states the local
equivalent.

**ADR-0012** (accepted): unchanged, except that exports and snapshots carry per-workspace Runway
rows, and the Runway database moves to schema 3 for D13's step markers.

## Versioning

This architecture is the next major version: **Vermilian v2.0.0**. Workspace configuration moves
from shared tracker articles to machine-local SQLite storage, with a one-time migration and
storage schemas that older versions refuse.

- The development cycle targets `2.0.0`. Interim personal previews use SemVer prerelease
  identifiers: `2.0.0-preview.1`, `2.0.0-preview.2`, and so on.
- The v2.0.0 release notes document the breaking changes, the v1.x → v2.0.0 migration path,
  compatibility limits (older builds refuse migrated data; their tracker writes are not prevented)
  and the rollback procedures in D10.
- v1.x release tags and artifacts are preserved.
- The final signed `v2.0.0` tag and the public release are human-only, under the deferred public
  release ([VERM-198](https://youtrack.kevininscoe.com/issue/VERM-198)). Public-release preparation
  is not a prerequisite for personal previews.

## Implementation roadmap

Children of [VERM-234](https://youtrack.kevininscoe.com/issue/VERM-234), in execution order. Each
milestone marked *human gate* waits for the user's explicit authorization.

| Milestone | Issues |
|---|---|
| M1 — this ADR and documentation | VERM-243 |
| M2 — persistence foundations and journal support | VERM-172 to VERM-176 (state database, journal), VERM-244 (D13 support) |
| M3 — store and read/write paths | VERM-245, VERM-246, VERM-247 |
| M4 — isolation, migration, rollback protection, restore | VERM-248 (D14), VERM-233 (typed errors), VERM-249 (schema guards, packaged older-build tests), VERM-250 (rollback checks, build retirement procedure), VERM-251, VERM-252 (migration), VERM-253 (restore; rehearsal is a human gate), VERM-254 (sync prevention, legacy import) |
| M5 — first computer: `2.0.0-preview.1`, live migration, acceptance (*human gate*) | VERM-255 |
| Markdown import project association | VERM-133 |
| M6 — export, import, portability | VERM-256, VERM-257, VERM-258, VERM-259, VERM-260 |
| M7 — second computer, then legacy archive protection (*human gates*) | VERM-261, VERM-262 |
| M8 — remaining multi-workspace membership and health work | VERM-208, VERM-171 remainder |

## Consequences

- Workspaces diverge between computers by design; moving one is an explicit export and import.
- The cross-machine concurrency machinery (storage marker as a write gate, membership records,
  field-by-field protection) is not built; about 4,700 lines of article-based code are retired
  after both computers migrate.
- Each computer migrates once, under a deliberate preview, with verified backups and a tested
  restore. Older builds must be retired from normal use first, because local schema guards cannot
  stop their tracker writes.
- Multi-store local operations become recoverable rather than atomic; recovery always waits for the
  user's decision.
- Builds older than v1.3.0 can still write `_vermilian-config` after retirement; this residual risk
  is accepted and documented.
