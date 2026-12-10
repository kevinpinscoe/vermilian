# Feature: Health and Consistency

## Description

**Settings ▸ Health and Consistency** is Vermilian's central, read-only consistency check,
comparable to a filesystem checker or a `doctor` command. It looks across Vermilian's local stores,
its configuration and the trackers, explains each discrepancy it finds, and lets the user choose
every repair individually. Nothing is repaired automatically.

Architecture and storage: [ADR-0014](../../docs/adr/0014-local-storage-policy.md) (local storage
policy, `vermilian-state.sqlite`, the operation journal), amended by
[ADR-0015](../../docs/adr/0015-machine-local-workspaces.md). Epic:
[VERM-171](https://youtrack.kevininscoe.com/issue/VERM-171).

**Status: planned, not yet available.** The First Usable Milestone (VERM-172 to VERM-182) delivers
the tab, the local checks and the configuration-article check; repairs, automatic triggers, ticket
checks and post-write verification follow (VERM-183 to VERM-190).

## Acceptance criteria

### Location and runs

- [ ] The tab is under **Settings**, which stays reachable when tracker connections fail.
      Vermilian has no Tools menu.
- [ ] Three scopes: **Quick** (local checks, no tracker request), **This workspace** and
      **Everything**.
- [ ] A run shows progress and can be **cancelled**. Only one run per scope runs at a time.
- [ ] Routine findings never open a modal dialog. Open warnings show as a dot on the Settings gear
      (VERM-184).
- [ ] **Copy report** copies the findings, redacted: no credential value, token or key ever appears.

### Findings

- [ ] Each finding shows: the affected object or file; the workspace and tracker context; severity;
      the expected and observed state; the last successful verification; and the recommended
      recovery action.
- [ ] Each finding has a stable ID, so the same discrepancy is the same finding across runs.
- [ ] A finding is resolved only when a **complete** run of the same check over the same scope no
      longer reports it. A cancelled, failed or partial run is recorded as incomplete and resolves
      nothing.
- [ ] A tracker 404 is reported as **unavailable**, never as deleted. A 401 or network failure is a
      connection finding, not one finding per ticket.
- [ ] Severities are conservative, to avoid false alarms.

### Read-only contract

- [ ] A check never modifies application data, the Runway database, configuration files,
      credentials, the operation journal or tracker objects.
- [ ] Checks open SQLite read-only and reach trackers with GET requests only, within a
      per-connection budget: at most 4 concurrent requests, 50-ticket batches, and Jira 429
      back-off honoured.
- [ ] The diagnostic framework writes only its own `run`, `finding` and `verification` records in
      `vermilian-state.sqlite`.
- [ ] Packaged acceptance: a full run against the fake YouTrack and fake Jira sends no tracker write
      and leaves `runway-metadata.sqlite`, the settings, workspace, identity and stand-up files,
      the credential files and the journal tables byte-identical (VERM-181).

### First Usable Milestone checks

- [ ] Local files and the last-good settings (VERM-166).
- [ ] The Runway database: header, quick check and referential consistency.
- [ ] The stand-up record.
- [ ] Credential presence (never credential values).
- [ ] The configuration article's identity and content fingerprints (VERM-180). After a computer
      migrates under ADR-0015, this covers the master-plan article and the legacy archive only.
- [ ] Backup storage: storage used, free space, the number and age of retained backups, which
      backups are protected by the unfinished-operation rule, backup failures and
      insufficient-space findings (VERM-178).

### Later checks

- [ ] Ticket references in the Runway, Priority Desk, dismissals and the timer (VERM-185).
- [ ] Local-store and coordinated-operation consistency, including the operation journal
      (VERM-187).
- [ ] Timer recovery records (VERM-188).
- [ ] Post-write verification after a consequential configuration write: identity and content
      fingerprints read back and compared with the journaled intent (VERM-183).

### Triggers

| Automatic | By hand only |
| --- | --- |
| Lightweight local checks at startup, after the window shows, with no tracker request | Comprehensive integrity scans (`PRAGMA integrity_check`, all files) |
| Lightweight checks for the workspace being opened | Bulk remote ticket verification |
| Credential and connection-change verification | |
| The one affected tracker object after an error (debounced) | |
| Post-write verification after a consequential configuration change | |

- [ ] No polling and no routine modal interruptions.

### Repairs (VERM-186)

- [ ] Each repair is authorized individually, revalidated just before it runs, and recorded in the
      operation journal. There is no automatic repair and no **Fix all**.
- [ ] The confirmation names where the change happens: *This changes only this computer's Runway
      database*, or *This writes to the shared YouTrack configuration article for workspace X*.
      Repairs to shared configuration articles exist only on a legacy installation before ADR-0015
      migration; after migration, workspace configuration repairs are local. Legacy archive and
      master-plan article operations follow their own approved requirements.
- [ ] Removing a reference never deletes or changes the tracker ticket. No repair deletes a tracker
      ticket, overwrites remote configuration, restores a backup or discards data without its own
      confirmation.

### State database damage and recovery (VERM-175, VERM-176)

- [ ] A damaged `vermilian-state.sqlite` is preserved in `state-damaged/<UTC>/` with its `-wal` and
      `-shm` files, never deleted or recreated automatically, and reported as a finding.
- [ ] While the state database's or the journal's integrity cannot be established, membership
      changes, coordinated imports, consequential configuration writes and repairs refuse to start
      with a clear message.
- [ ] Read-only access continues wherever the data can still be read.
- [ ] An ordinary local Runway edit is allowed only when Vermilian can independently establish
      that the affected workspace is unlocked and the edit cannot interfere with an unfinished
      coordinated operation (a determination that relies on the damaged journal or lock records
      does not count). Otherwise the edit is refused, with a message naming the damage.
- [ ] Workspace locks are never bypassed because the journal is damaged or unavailable; an
      unreadable lock counts as held.
- [ ] The tab offers three recovery choices, each confirmed: restore a verified backup the user
      selects explicitly, the newest offered first, after its preview shows which operations it
      holds; salvage readable journal rows into a new
      database; or, after explicit confirmation that unresolved records may be lost, start a new
      database. The damaged file is kept in every case.
- [ ] Interrupted and `unresolved` operations are listed with their classification (ADR-0014
      section 6). Nothing uncertain is replayed; repeating one is a new operation the user starts.
- [ ] **Cross-computer disaster recovery** (last resort, not a workspace transfer; VERM-175,
      VERM-259): the user explicitly selects a backup and sees a preview (source installation,
      time, schema, workspaces, unfinished operations); its integrity, schema compatibility and
      journal records are verified first; the destination's existing recoverable state is backed
      up and verified before anything is replaced; protected backups are kept; source and
      destination installations are identified by installation ID; restored workspace identities
      are confirmed explicitly; credential references are resolved and validated against this
      computer; timer and worklog safeguards apply; nothing is applied without confirmation.
- [ ] Operations from another installation's backup are shown as **quarantined**, exportable as a
      report, never replayed.

### Testing

- [ ] Unit tests cover every check, redaction, budget and cancellation, resolution only on complete
      runs, every journal state transition, migration, backup verification, retention, damage
      preservation and quarantine on an installation-ID mismatch.
- [ ] Packaged e2e acceptance (VERM-181, VERM-189) runs isolated, never on the user's physical
      desktop.

## Not in scope

- Distributed locking between computers. Everything here is local to one installation.
- Continuous or background polling of every tracker ticket.
- Any change to the Runway snapshot export and import contract.
