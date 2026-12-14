# ADR-0014: Local storage policy and the state database

Date: 2026-12-10
Status: Accepted (decisions approved 2026-12-04,
[VERM-171](https://youtrack.kevininscoe.com/issue/VERM-171); amended by
[ADR-0015](0015-machine-local-workspaces.md), 2026-12-10; this wording accepted by Kevin on
2026-12-10 with the corrections applied in
[VERM-172](https://youtrack.kevininscoe.com/issue/VERM-172); section 10's mechanism changed with
Kevin's approval on 2026-12-11, [VERM-174](https://youtrack.kevininscoe.com/issue/VERM-174)).

Related: [ADR-0011](0011-workspace-isolation-and-tracker-providers.md) §7 (portable snapshots,
clarified below), [ADR-0012](0012-workspace-runways.md) (Runway storage),
[ADR-0013](0013-non-exclusive-project-membership.md) (referenced, not amended),
[ADR-0015](0015-machine-local-workspaces.md) (machine-local workspaces, which amends this policy and
stores workspace configuration in the state database defined here). Specification:
[Health and Consistency](../../spec/features/health-and-consistency.md).

**What exists today and what is planned:**

| Implemented (v1.x) | Planned |
| --- | --- |
| `runway-metadata.sqlite`, its header checks, migrations, snapshot export and import, and `runway-backups/` | `vermilian-state.sqlite`, its backups, damage preservation and recovery (VERM-173, VERM-175) |
| Workspace configuration in shared YouTrack articles (ADR-0011, VERM-53) | One process per data directory (VERM-174) |
| | The operation journal (VERM-176, VERM-244) and the diagnostics (VERM-177 onwards) |
| | Machine-local workspace configuration, Runway schema 3 and the v2.0.0 rules (ADR-0015) |

The policy in section 1 applies now. Everything else in this ADR describes planned behaviour
unless it names an existing file.

## Context

Vermilian keeps one local SQLite database today, `runway-metadata.sqlite` in the application data
directory (`app.getPath('userData')`). It is opened with Node's built-in `node:sqlite`, checked by
header (`application_id` `VRML`, `user_version`), migrated under `BEGIN IMMEDIATE` after a
verified `VACUUM INTO` copy, exported as a portable snapshot with the online `backup()` API, and
imported only after validation, preview and a verified pre-import backup.

Three pieces of planned work need durable local records that do not belong in that database:

- the **Health and Consistency** diagnostics (VERM-171), which record findings, runs and
  verification history;
- **coordinated operations** that change local or remote state in several steps (project
  membership, coordinated imports, consequential configuration writes, repairs, and ADR-0015's
  migration, workspace import and deletion), which need a journal that says what was intended and
  what is known to have happened;
- ADR-0015's **machine-local workspace configuration**.

Adding tables to the Runway database would raise its `user_version`, so every older Vermilian
would refuse the Runway database, and snapshot import (which requires the snapshot's schema to be
identical to this version's) would break.

At the same time, Kevin runs Vermilian on Fedora and macOS. Sharing a live data directory between
them, or syncing live database files with a file-sync tool, would corrupt SQLite databases and
let two computers act on one journal.

## Options considered

| Option | Pros | Cons |
| --- | --- | --- |
| New tables in `runway-metadata.sqlite` | One file to back up | Raises the Runway schema; older builds refuse it; snapshot import breaks; health and journal data would travel inside snapshots |
| **Separate `vermilian-state.sqlite` on shared SQLite utilities** | Runway schema and snapshot contract unchanged; journal never exported; one set of header, migration, backup and integrity code | A second database to back up and protect |
| A separate append-only intent file beside the database | Survives some database damage | A second journal with its own format, recovery code and failure modes |
| Shared data directory or file-level sync between computers | No export or import needed | Corrupts live SQLite files and journals; no safe locking between computers |

## Decision

### 1. Each installation owns its local data

- Each installation owns its application data directory and every SQLite database in it. Nothing in
  them is shared with another computer at the file level.
- Running Vermilian on Fedora and macOS at the same time stays supported. Each has its own data
  directory.
- **Not supported:** two processes or two computers using the same live data directory, including
  over NFS, Samba or another shared filesystem.
- **Live SQLite databases and active operation journals are never synchronized** by Syncthing,
  cloud-drive sync, bidirectional rsync or any equivalent file-level mechanism.
- "Shared operation journal" means **shared between the components of one installation**. It never
  means a database file shared between computers.
- **Workspace configuration moves between computers only by explicit export and import; tracker
  data is reached through the tracker APIs** (amended by ADR-0015 D11; see *Amendment* below).
  Runway data moves between computers by snapshot export and import (section 3).
- Copying or synchronizing **completed** files is allowed: finished snapshot exports, finished
  workspace exports, and verified, closed database backups written by the online backup API. A
  live database file, or a copy of one taken while it is open, is not such a file.

### 2. Four separate things

The policy keeps four things apart:

1. **Independent local application data directories**, one per installation (section 1).
2. **Remote data reached through the tracker APIs.** Tickets, fields, worklogs and the master-plan
   article stay in YouTrack and Jira. Until a computer migrates under ADR-0015, its workspace
   configuration also stays in the shared configuration articles, under ADR-0011 and ADR-0013.
3. **Portable, application-controlled exports**: the Runway snapshot (unchanged), and ADR-0015's
   workspace export.
4. **Installation-specific recovery backups**: `runway-backups/` and `state-backups/`. They
   restore this installation; they are not an exchange format.

**Moving completed files between computers.** A finished snapshot or workspace export is moved by
any means and imported through the application, which validates and previews it. That is the only
routine way to move Runway data or workspace configuration.

**Cross-computer disaster recovery (approved 2026-12-10, last resort).** Restoring a verified state
database backup taken on another computer is a disaster-recovery mechanism, for example after a
disk loss with no host backup. It is **not** a workspace transfer mechanism. It is done only through
the planned recovery interface (VERM-175 builds and tests it; VERM-259 covers restores of the
machine-local workspace store), which must:

1. let the user **explicitly select** the backup to restore and **preview** it (source
   installation, time, schema, workspaces, unfinished operations); the choice never depends on file
   names, file times or which backup is newest;
2. **verify** the backup's integrity, schema compatibility, and journal records and checksums
   before offering it; a backup that fails is never restored;
3. take and verify a backup of the destination's existing recoverable state first, and keep it;
4. preserve every protected backup (section 7); nothing is deleted to make room;
5. reliably identify the **source and destination installations** by their installation IDs;
6. mark **every unfinished operation from another installation `quarantined`**: shown and
   exportable as a report, never replayed, until Kevin explicitly reconciles it;
7. require explicit confirmation of the **restored workspace identities** before any is used;
8. **resolve and validate every credential reference against the destination computer**, never
   trusting the source computer's resolution;
9. keep the existing timer and historical worklog reconciliation safeguards (ADR-0015 D10): the
   restore is refused while held or uncertain worklogs exist, worklogs submitted since the backup
   was taken are listed for confirmation, and a restore never reverses a submitted worklog;
10. apply nothing until the user confirms the previewed restoration.

### 3. Runway snapshots are unchanged

The Runway snapshot export and import between computers remains a supported feature. This policy
neither prohibits nor deprecates it, and changes nothing in its contract:

- formats, compatibility, validation and preview are unchanged: versions 1 and 2 accepted, the
  identical-schema check, the exporting computer and time, and the newer-local-changes warning;
- the snapshot covers `runway_entry`, `dismissal` and `runway_item`;
- import safeguards are unchanged: private copy, validation, preview, confirmation, verified
  pre-import backup, single-transaction replace;
- a snapshot never contains health records, verification history, operation journals, workspace
  configuration or credentials, because those live in `vermilian-state.sqlite` (or in credential
  storage), which export never reads;
- snapshot import touches only the Runway database. It never replays a remote operation.

The functional contract above is preserved. **Planned compatibility change:** ADR-0015 moves the
Runway database to schema 3 (its step-marker table, VERM-244), so from v2.0.0 a snapshot is a
schema 3 file. A v1.x build refuses it with its existing newer-schema error and does not change it.
ADR-0015 and its children define the schema 3 change and its snapshot compatibility rules; the
state database itself never changes the Runway schema.

**Clarification of ADR-0011 §7.** ADR-0011 §7 says "a snapshot is always the whole database".
With a second database, this reads **"a snapshot is always the whole Runway database"**
(`runway-metadata.sqlite`). This is a wording clarification only, recorded here rather than by
editing ADR-0011; the contract is unchanged.

### 4. The state database: `vermilian-state.sqlite`

A separate database, `userData/vermilian-state.sqlite`, beside the Runway database. It uses SQLite
utilities shared with the Runway database (header, migration, verified backup, integrity checks and
preservation; VERM-173), so the Runway database's own behaviour is unchanged.

It holds two kinds of data:

| | Diagnostic data | Durable operation records |
| --- | --- | --- |
| Tables | `run`, `finding`, `verification` | `operation`, `operation_step`, `operation_event` (the operation journal) |
| Rebuildable? | Yes, by running the checks again | **No.** They record intended changes that may still be unresolved. |
| Backup | Covered by the database backup, not relied on | **Required**, verified |
| On damage | Preserved with the database; may be rebuilt after Kevin's recovery decision | Preserved; affected operations fail closed; recovery needs Kevin's decision |

ADR-0015 adds the machine-local workspace configuration to this database, protected by the same
backups. Its schema is defined there.

**One journal.** There is one operation journal per installation, used by membership changes,
coordinated imports, consequential configuration writes, repairs and ADR-0015's coordinated local
operations (VERM-176, VERM-244). No component builds its own.

Each operation records a unique ID, kind, owning component, workspace and tracker context, a
redacted intent payload with no credential, and the base state it was made from. Its status is one
of `pending`, `applying`, `applied-unverified`, `completed`, `state-verified`, `failed`,
`unresolved` (with a reason: `original-state`, `conflict`, `unavailable` or `unobservable`) or
`quarantined`. Every transition is recorded with a timestamp. The intent is durable before any
remote write and kept until every write is confirmed.

### 5. Journal protection

- **Durability.** The state database runs in WAL mode with `synchronous=FULL`. Each operation and
  step row carries a SHA-256 checksum of its own canonical fields; a copy whose rows fail it is
  treated as damaged.
- **Migrations** follow the Runway pattern: a verified `VACUUM INTO` copy first, the migration under
  `BEGIN IMMEDIATE`, and a newer or incomplete schema refused.
- **Verified backups** are written with the online `backup()` API to a temporary file in
  `userData/state-backups/`, and **count only once durably published**: `integrity_check` passes,
  the journal row counts match and the rows and checksums read back, the file is synced, atomically
  renamed to its final name, and the parent directory is synced where the platform supports it.
  An integrity check alone is never taken as proof that a backup survives power loss. On Windows
  the parent directory cannot be synced, and the approved VERM-169 wording applies.
- **When backups are taken:** before every migration, daily at the first startup of the day, before
  any journal recovery action, and as **boundary backups** around consequential operations
  (section 6).
- **Damage.** If the header, `quick_check` or the journal tables fail on open, the database is
  closed, copied with its `-wal` and `-shm` files to `state-damaged/<UTC>/`, and kept. It is never
  deleted, recreated or overwritten automatically.
- **Fail closed.** While the state database's or the journal's integrity cannot be established:
  - every operation that needs the journal refuses to start with a clear message: membership
    changes, coordinated imports, consequential configuration writes and repairs;
  - read-only access continues wherever the data can still be read, and the diagnostics report the
    damage;
  - an ordinary local Runway edit is permitted **only** when Vermilian can independently establish
    that the affected workspace is not locked and that the edit cannot interfere with an unfinished
    coordinated operation. A determination that would rely on the damaged or unavailable journal
    or lock records is not independent. **If it cannot be made reliably, the edit is refused**;
  - **workspace locks are never bypassed** because the journal is damaged or unavailable. An
    unreadable lock counts as held.
- **Recovery is Kevin's decision**, each choice confirmed: restore a verified backup that the user
  selects explicitly (the newest is offered first), after its preview shows which operations it
  holds; salvage readable journal rows into a new database, keeping
  the damaged file; or, after he confirms that unresolved records may be lost, start a new
  database, still keeping the damaged file.
- **Interrupted operations.** At startup, `pending`, `applying` and `applied-unverified` operations
  are listed. The owning component re-reads the remote state and either confirms completion
  idempotently or marks the operation `unresolved` for Kevin. Nothing is replayed blindly.

### 6. Recovery between daily backups

- **Before the first remote write** of a consequential operation, its full intent (every planned
  step, the base state and the intended change) is committed, then a boundary backup is written and
  durably published. **If that backup cannot be created and verified, the operation does not
  start**; nothing has touched the tracker.
- Each remote step's outcome is committed as soon as it is known.
- **After the last remote step**, a second boundary backup records the final outcome. If it fails,
  the outcome is still committed in the live database, a finding is raised and the next backup
  retries. No remote change is undone.
- Long operations also take a boundary backup every **25 steps or 60 seconds**, whichever comes
  first (the approved initial interval; VERM-176 tunes it from measurements and records the
  result).
- Diagnostics, reading and Runway editing take no boundary backups.

**Observing remote state is not observing execution history.** After a restore, an operation whose
outcome is not recorded becomes `applied-unverified`, and reconciliation classifies it:

| Observation | Classification |
| --- | --- |
| Matches the intended state | `state-verified`: the desired state is present; this does **not** prove this operation executed it |
| Matches the starting state | `unresolved` (`original-state`): never `failed`, and never authorizes a repeat |
| Matches neither | `unresolved` (`conflict`) |
| Remote state unavailable | `unresolved` (`unavailable`) |
| Effects cannot be reliably observed | `unresolved` (`unobservable`) |

Only a tracker response recorded by this operation establishes `completed`, and `failed` is used
only when such a recorded response showed the write was rejected. **An operation whose outcome is
uncertain is never replayed automatically.** Repeating one is a new operation that Kevin starts
after reviewing the classification; for non-idempotent kinds (creation, appends such as comments,
time logging, operations with secondary effects) the confirmation warns that a repeat may duplicate
the effect. VERM-176 records, per operation kind, whether it is idempotent and how its effect is
recognized.

Guarantees: the recovery point for consequential operations' **intent is zero, provided the
verified pre-operation boundary backup remains recoverable** (it does not survive, for example, a
disk failure that also destroys the backups); for outcomes it is the last boundary backup, after
which outcomes are classified, not proven; for diagnostic data it is the last backup of any kind,
the rest being rebuilt by running the checks.

#### Record by VERM-176 (2026-12-12): the journal as implemented

**Recovery guarantees and recovery-point limits.**

- *Intent:* recovery point zero, **provided the verified pre-operation boundary backup remains
  recoverable**. No remote write happens before that backup is published; if it cannot be, the
  operation does not start.
- *Outcomes after a crash* (the live database intact): every committed step outcome survives (WAL,
  `synchronous=FULL`). A step committed `applying` whose answer was not committed becomes
  `uncertain` and the operation `applied-unverified`.
- *Outcomes after damage and a restore:* the last boundary backup (at most 25 steps or 60 seconds
  of outcomes, plus the outcomes of a step in flight). Later outcomes are **classified** by
  reconciliation, never proven.
- *Diagnostic data:* the last backup of any kind; the rest is rebuilt by running the checks.

**`failed` from the journal's own record.** Besides a recorded tracker rejection, `failed` records
an operation the journal shows **never sent anything**: its pre-operation boundary backup failed,
or it was interrupted (or abandoned) before its first step was committed `applying`. Accepted by
Kevin on 2026-12-12, on condition of a reliable machine-readable distinction: the journal exposes
`nothingSent`, true only for a `failed` operation none of whose steps was ever committed
`applying`; the event note ("not started") is descriptive only. This is a record, not an observation: it is never derived from the tracker's
state, and reconciliation never produces `failed`.

**Start-up.** Interrupted operations are listed and settled from their records before the daily
backup: `pending` with no step started → `failed` ("not started"); `applying` → `completed` or
`failed` when every answer was recorded, otherwise `applied-unverified`. The owning component then
reconciles. Another installation's operations stay `quarantined`.

**Idempotence and effect recognition per kind** are recorded in code (`operationKinds.ts`) and in
the RUNBOOK ("Operation journal"); a kind cannot start until both are recorded. A repeat is a new
operation linked by `repeatOf`; for a non-idempotent kind whose original outcome is uncertain it
needs the acknowledgement that it may duplicate the effect.

**Performance (measured 2026-12-12, FLDW spinning `/home` disk, 4.3 MB database).** A journal step
(two flushed commits) 175 ms median; a boundary backup 1.4 s median, 4.0 s at the 95th percentile.
The approved interval of 25 steps or 60 seconds is **kept**: a boundary backup is about a quarter of
a 25-step stretch before tracker time, an accepted cost (Kevin, 2026-12-12: no durability traded for
speed), and a longer interval would widen the window of outcomes that can only be classified after
damage.

**Remaining failure scenarios** (proposal §3.8.1, as they apply to the implementation):

- **Same-disk failure** destroying the live database and every backup: only the host backup helps;
  reconciliation against the tracker is by hand.
- **Lost post-call commit:** the operation becomes `applied-unverified` and is reconciled; it is
  uncertain, never lost.
- **Concurrent remote edits or reverts** before reconciliation: the classification describes the
  state seen (`unresolved`, or at most `state-verified`), never execution history.
- **Unobservable effects:** `unresolved` (`unobservable`), without asking the owner for kinds that
  declare it.
- **Failed interval or final boundary backup:** the operation continues or completes, with its
  outcome only in the live database until the next backup; the failure is reported.
- **Unreliable flush**, including Windows' missing directory sync (VERM-169), and **logical damage**
  outside journal rows, as section 5 states.
- **A multi-workspace operation** records its first workspace on the operation row and holds a lock
  row for every workspace; the "unfinished operation without its lock" safeguard covers the first.
  VERM-244 records the full affected set and its images.
- **No atomicity and no distributed locking:** remote writes are not transactional, and locks bind
  only this installation.

### 7. Retention (approved 2026-12-04)

| What | Kept |
| --- | --- |
| Daily backups, including boundary backups | 14 days |
| Pre-migration backups | 90 days |
| Pre-recovery backups | 90 days |
| A backup holding the newest recoverable copy of an unfinished operation | **Never removed automatically**, whatever its age |
| `completed` operations | 90 days, then compacted to a summary row |
| `failed`, `unresolved` and `quarantined` operations | Until explicitly resolved, or until Kevin authorizes removal |
| Damaged-database evidence (`state-damaged/<UTC>/`) | Until Kevin explicitly authorizes removal |

Disk use is therefore **not strictly bounded** by the 14-day window. The local checks (VERM-178)
report backup storage used, free space, the number and age of retained backups, which are
protected, and backup failures. Protected backups are never deleted to reclaim space: when space
runs out, the pre-operation backup fails and consequential operations refuse to start until Kevin
frees space or resolves the operations.

### 8. Read-only diagnostic contract

- A check never modifies application data, Runway contents, configuration files, credentials, the
  operation journal or remote tracker objects. Checks open SQLite read-only and reach trackers with
  GET requests only, within a per-connection budget (at most 4 concurrent requests, 50-ticket
  batches, Jira 429 back-off honoured).
- The diagnostic framework itself may write only its own findings, verification records and run
  metadata (`run`, `finding`, `verification`).
- A finding is resolved only by a **complete** run of the same check over the same scope that no
  longer reports it. A cancelled, failed or partial run resolves nothing.
- Repairs are separate. Each is authorized individually, revalidated just before it runs and
  recorded in the journal. There is no automatic repair and no *Fix all*.
- **Where a repair writes.** A repair that writes a shared workspace configuration article applies
  only to a legacy installation before ADR-0015 migration. After migration, workspace configuration
  repairs are local to the state database. Operations on the legacy archive and the master-plan
  article stay governed by their own approved requirements (ADR-0015).

### 9. Fingerprints are kept separate

| Value | Made from | Used for |
| --- | --- | --- |
| Identity fingerprint | normalized server URL, article ID, project, title, format version | pre-write identity check; detects a renamed, moved or substituted article |
| Content fingerprint | SHA-256 of the normalized content only | the intended-write record and post-write comparison |
| Observation metadata | tracker `updated` time, `updatedBy` where available, time observed | context in findings; never part of a fingerprint |

After ADR-0015 migration, the configuration-article checks shrink to the master-plan article and
the legacy archive; the fingerprints apply to those.

### 10. One process per data directory

Decision D is enforced by a Vermilian-owned, OS-level ownership lock, not by Electron
(implementation change approved by Kevin on 2026-12-11, VERM-174; the decision itself is
unchanged). Electron's `app.requestSingleInstanceLock()` is not used at all: in VERM-174 testing it
let two simultaneous launches both start, and it terminated an unresponsive owner after about 20
seconds and took over its directory.

**Ownership.** At module load, before Electron is ready and before any database, timer recovery,
journal processing, configuration or state write, IPC handler, tracker operation or window, the
data directory is resolved (including `--user-data-dir`) to its canonical path and claimed with a
kernel object that is exclusive by construction and released by the operating system when the
process ends, however it ends:

| Platform | Ownership object |
| --- | --- |
| Linux | A listening Unix socket in the abstract namespace (`bind` is atomic; `EADDRINUSE` while held) |
| macOS | `O_EXLOCK \| O_NONBLOCK \| O_NOFOLLOW` on `vermilian-owner.lock` in the data directory, which must be a regular file |
| Windows | A named pipe created as the first instance (`FILE_FLAG_FIRST_PIPE_INSTANCE`) |

The ownership key is the data directory's file-system identity only (device and inode; volume
serial number and file ID on Windows). It contains no user name, environment variable or path, so
symbolic links, junctions, `..`, case variants and bind mounts of one directory have one owner,
and so does every user or environment that reaches that directory. A file system that reports no
file identity fails closed. There is no stale-lock recovery: nothing removes another process's
ownership, and no decision is made from process IDs, timestamps or elapsed time.

**Start-up.** The owner initializes exactly once, after both ownership and Electron's readiness
(`app.whenReady()`). A launch that is not the owner points Chromium at a private scratch profile
before Chromium opens the protected one, asks the owner to show its window, and exits with code
0, also when the owner is still starting or does not answer. An acquisition error is distinct
from that refusal: the directory (`--user-data-dir` when given, never Chromium's fallback
profile) cannot be resolved or identified, or the lock cannot be taken for any reason other than
another owner. The launch then reports it and exits with code 5 without initializing.

**Lifetime.** Ownership is held until the process ends and is released by the operating system;
quit, window closure, SIGTERM, logout, timer checkpoint persistence, database closure and other
shutdown work all happen while it is held. If the ownership handle ever closed while the process
still ran, Vermilian stops rather than continue unowned.

**Activation.** A dedicated local channel replaces Electron's `second-instance` event. It accepts
one fixed request ("show the window") and nothing else: no commands, data, executable content or
credentials. The owner queues a request that arrives before initialization and delivers it once
afterwards, coalescing repeats; it acknowledges only a request it has delivered or queued. The
server bounds each connection's time (2 seconds), size and the number of connections; the second
launch has an absolute 3-second deadline. On Linux and Windows the channel is the ownership
endpoint itself; on macOS it is a socket in the user's private temporary directory, created only by
the lock holder, which removes a leftover endpoint only if it is that user's socket. A failed
activation never affects ownership, and an unresponsive owner is never terminated or taken over.

**The macOS lock file.** `vermilian-owner.lock` is never deleted, replaced or recreated while
Vermilian may be running. Application-controlled database recovery and restoration, migration,
backup retention and cleanup, workspace import and state replacement must leave it, and the data
directory's identity, in place.

**Limits.** It is **not** a lock between computers and not a distributed lock: a data directory
shared over a network file system is unsupported (macOS may then fail closed). On Linux, abstract
sockets are per network namespace, so launches in separate network namespaces (some sandboxes) do
not see each other. Another local user can occupy the Linux socket name or the Windows pipe name;
Vermilian then refuses to start rather than start twice. Native packaged acceptance on macOS is
VERM-261; Windows packaged enforcement is validated by the contention tests in Electron's runtime,
not by a packaged Windows test.

### Amendment by ADR-0015 (2026-12-10)

As approved, the VERM-171 proposal said: "cross-computer sharing continues through the tracker APIs
(configuration articles, membership records) and through explicit application-level transfer
(snapshot export and import)". ADR-0015 D11 replaces the first half with: **"workspace
configuration moves between computers only by explicit export and import; tracker data is reached
through the tracker APIs"**. Section 1 above carries the amended text. Until a computer migrates
under ADR-0015, it keeps using the shared configuration articles exactly as v1.x does.

## Consequences

- The Runway schema and the snapshot contract are untouched by the state database; a regression
  test (VERM-181) fails the build on any accidental change.
- One journal, one set of SQLite utilities, one backup and recovery path for every coordinated
  operation and for the machine-local workspace store.
- Consequential operations cost two to four boundary backups each. They are user-initiated and
  infrequent; VERM-175 measures a synthetic 50 MB database, and a 95th percentile over 500 ms goes
  to Kevin before VERM-176 relies on it.
- A second durable store must be maintained: backups, retention, damage preservation and a recovery
  interface in **Settings ▸ Health and Consistency**.
- Everything here is local to one computer. It is not distributed locking and does not make remote
  writes atomic; races from unconditional YouTrack writes remain.
- While the state database is damaged, some ordinary Runway edits are refused (section 5). This is
  deliberate: a lock is never bypassed.
- Remaining failure scenarios: a disk failure that destroys the live database and every backup
  (only the host backup helps); a crash after a remote call but before its outcome is committed
  (recovered as `applied-unverified`); concurrent remote edits; unobservable effects; storage that
  acknowledges a sync it did not perform; logical damage `integrity_check` misses outside the
  checksummed journal rows; and a user who deletes or file-syncs the data directory against this
  policy. The installation ID detects a database moved between computers; it cannot prevent sync
  damage.
- Single-instance enforcement changes behaviour for anyone who runs two copies on one profile today
  (approved as Decision D).

## Decisions recorded

Approved by Kevin on 2026-12-04 (VERM-171, proposal
`vermilian/health-and-consistency-proposal-20261204.md`, revisions 1–4):

| | Decision |
| --- | --- |
| A | Separate `userData/vermilian-state.sqlite`, on SQLite utilities shared with the Runway database |
| B | One local operation journal, in that database |
| C | A First Usable Milestone with its own packaged acceptance and release-readiness gates |
| D | One Vermilian process per application data directory, enforced |
| E | Lightweight automatic checks and event-driven verification; comprehensive scans and bulk remote verification by hand only; no polling; no automatic repair |
| F | Children filed for the approved breakdown |
| G | Retention as in section 7 |
| H | Boundary backups kept 14 days; a backup holding the newest copy of an unfinished operation kept indefinitely |
| I | Initial boundary interval 25 steps or 60 seconds, tuned in VERM-176 |
| J | VERM-175 runs the 50 MB performance test; p95 over 500 ms goes to Kevin |
| K | Reconciliation classifications as in section 6; boundary backups durably published; backup storage diagnostics in VERM-178 |
