# E2E acceptance-criteria coverage (PLAN 3.3)

Maps each `spec/features/*.md` acceptance-criteria section to how it is verified.
Legend:

- ✅ **E2E** — automated Playwright test (file noted)
- 🧪 **Unit** — Vitest covers the underlying logic (not the rendered flow)
- ✋ **Manual** — documented in `TESTING.md` (DnD reorder Playwright can't drive — see fixmes)
- ⬜ **Gap** — e2e-testable against the current fake-YouTrack harness, not yet written
- 🚫 **Out of harness** — needs Claude/OS dialogs/keyring/real network; not reachable in the fake harness today

The fake harness (`src/main/api/fakeYouTrack.ts`) serves projects, board issues, issue
detail, patch, move, create, delete, and the config Article — so board, detail, workspace,
and config flows are reachable. It does **not** mock Claude, OS file dialogs, the OS keyring,
notifications, or the timer worklog round-trip.

---

## workspace-navigation.md
| Section | Status | Where |
|---|---|---|
| Left-rail layout (project rows, count badge, active state) | ⬜ Gap | nav rows asserted indirectly in `workspace-nav.spec.ts` |
| Folder collapse/expand persistence | 🧪 Unit-ish | manual; localStorage |
| Collapsible rail (hamburger collapse / re-expand) | ✅ E2E | `workspace-folders.spec.ts` |
| Workspace switcher — create / Manage | ✅ E2E | `workspace-nav.spec.ts` (create workspace, Manage lists + blocks delete) |
| Folder management — add folder | ✅ E2E | `workspace-nav.spec.ts` (add folder) |
| Rail — Desk/Runway/All tasks pinned above the scrolling tree; Unassigned collapsible, collapsed by default, per workspace (VERM-266) | ✅ E2E | `rail-unassigned.spec.ts` |
| Machine-local computer — rail, Settings, board settings, dismissals and master-plan pointer read from the state database; no configuration-article read; hidden states never listed or activated (VERM-246) | ✅ E2E | `machine-local-reads.spec.ts` |
| Machine-local writes — board settings, dismissals and a layout rename saved to the state database, no article read or written; deletion refused (VERM-247) | ✅ E2E | `machine-local-reads.spec.ts` |
| Application write gate — arrival order, nested writes inline, lock checked inside the turn, `workspace-locked` names the operation, unknown/unreadable lock and no state database refuse, settings with no workspace still save; store writes revisioned, atomic and lock-checked in their transaction (VERM-247) | 🧪 Unit | `applicationWriteGate.test.ts`, `stateStore.test.ts`, `workspaceStore.test.ts`, `workspaceSettings.test.ts` |
| Folder management — rename / delete | ✅ E2E | `workspace-folders.spec.ts` |
| Folder management — move up/down | ✅ E2E | `workspace-folders.spec.ts` |
| Project assignment (drag between folders / across workspaces) | ✋ Manual | dnd-kit drag; `TESTING.md` |
| Add projects picker — membership, search, short names, ranking, refetch on open | ✅ E2E | `add-projects.spec.ts`, `add-projects-short-names.spec.ts` (VERM-120); ranking in `workspace.test.ts` |
| Add projects while the active workspace is still settling — the rail names the workspace it shows, the dialog saves to the one it was opened for, and refuses once the project list is another tracker's (VERM-268) | ✅ E2E + 🧪 Unit | `add-projects.spec.ts`; `shownWorkspace.test.ts` |
| Empty-state / onboarding banner | ✅ E2E | `workspace-nav.spec.ts` (fresh-install banner) |
| Manage workspaces — full names, reachable actions, scrolling list, delete confirmation beside its row, narrow and wide (VERM-165) | ✅ E2E | `manage-workspaces.spec.ts` |

## project-board.md
| Section | Status | Where |
|---|---|---|
| Refresh in All tasks and the Jira board — cache bypassed, Runway tickets, failure keeps the data (VERM-163) | ✅ E2E | `refresh.spec.ts`; 🧪 `manualRefresh.test.ts` |
| Board entry, header project name, view tabs | ✅ E2E | `board-header.spec.ts` (name), `board-interactions.spec.ts` (kanban tab) |
| Toolbar buttons present; New task opens modal | ✅ E2E | `board-toolbar-groups.spec.ts`, `create-task.spec.ts` |
| Search button opens filter bar + focuses search (Person descoped from MVP) | ✅ E2E | `board-filter-sort.spec.ts` |
| Group by (regroup + options) | ✅ E2E | `board-interactions.spec.ts` (regroup) |
| Main table — group headers, count badge | ✅ E2E | implied by `group-header` assertions |
| Main table — group collapse/expand chevron | ✅ E2E | `board-toolbar-groups.spec.ts` |
| Column reorder / resize / hide | ✅ E2E | `dnd.spec.ts` (reorder, resize, show/hide) |
| Column-header click sort + arrow | ✅ E2E | `dnd.spec.ts` (sort after reorder), `board-filter-sort.spec.ts` |
| Click row opens detail | ✅ E2E | `board-interactions.spec.ts`, `detail-panel.spec.ts` |
| Inline edit — summary text cell | ✅ E2E | `board-interactions.spec.ts` |
| Inline edit — chip cells (Status/Priority/Category) | ✅ E2E | `inline-chip-edit.spec.ts` |
| Inline edit — Due Date picker | ✅ E2E | `board-interactions.spec.ts` (sets a date on an undated task) |
| Quick-add `+ Add task` (Enter creates, Esc cancels) | ✅ E2E | `quick-add.spec.ts` |
| Kanban view render + columns | ✅ E2E | `board-interactions.spec.ts` |
| Kanban drag between columns | ✋ Manual | `TESTING.md` |
| DnD between groups | ✅ E2E | `dnd.spec.ts` (between-group) |
| DnD reorder within group | ✋ Manual | `dnd.spec.ts` fixmes + `TESTING.md` |
| DnD cross-board (highlight, confirm, cancel, same-project no-op) | ✅ E2E | `dnd.spec.ts` (cross-board) |
| Filtering (bar, pills, search, clear, empty state) | ✅ E2E | `board-filter-sort.spec.ts` |
| Empty state — project has no tasks ("No tasks in this project yet") | ✅ E2E | `empty-state.spec.ts` (Empty Project fixture) |
| Due Date range filter (Before / On / After / Range) | ✅ E2E | `board-filter-sort.spec.ts` (dated TEST fixtures) |
| Assignee filter (Me / Unassigned / named, All tasks + project board + Jira board) | ✅ E2E | `assignee-filter.spec.ts`, `board-search.spec.ts` (assigned TEST/TST2 and DEMO fixtures) |
| Board search — instant filter, backend search incl. Done, result opens detail, `/` shortcut, Jira top-bar scope, 401 message | ✅ E2E | `board-search.spec.ts` (fake Jira DEMO-109 Done fixture) |
| Data loading — Loader / Refresh / error Banner | ⬜ Gap | — |
| Inbox indicator (board header) | ✅ E2E | `board-header.spec.ts` (Team Inbox fixture) |

## task-detail.md
| Section | Status | Where |
|---|---|---|
| Narrow window — both panes scroll sideways so X and the header buttons are reachable; no bar when everything fits (VERM-164) | ✅ E2E | `detail-panel-scroll.spec.ts` |
| Refresh in both detail panels — row/card matches, edit kept, failure keeps the issue (VERM-163) | ✅ E2E | `refresh.spec.ts`; 🧪 `manualRefresh.test.ts` |
| Panel opens on row click | ✅ E2E | `detail-panel.spec.ts`, `board-interactions.spec.ts` |
| Close via × and Escape | ✅ E2E | `detail-panel.spec.ts` |
| Switch task while open | ✅ E2E | `detail-panel.spec.ts` |
| Header shows issue ID + project | ✅ E2E | `detail-panel.spec.ts` |
| Inline field edit (Enter saves / Esc reverts) | ✅ E2E | `detail-field-edit.spec.ts` |
| Links open via shell.openExternal | 🚫 Out of harness | — |
| Keyboard nav (Tab / Enter / Esc) | ⬜ Gap | — |
| Status change reverts on API reject | 🚫 Out of harness | fake never rejects |
| Timer integration (Start/Stop button) | 🚫 Out of harness | timer worklog |
| Delete + confirm dialog + remove | ✅ E2E | `detail-panel.spec.ts` |
| Loading / error states | 🚫 Out of harness | fake never fails |

## board-configuration.md
| Section | Status | Where |
|---|---|---|
| Storage & sync (Article load/create, debounce, retry, merge, version guard) | 🧪 Unit | `articleCodec.test.ts`, `youtrack.test.ts` |
| Column editor (Hide panel show/hide/reorder/width) | ✅ E2E (show/hide) / ⬜ Gap (width input, reset link) | `dnd.spec.ts` |
| Colour editor (Board settings → Colours) | ⬜ Gap | — |
| Views tab (rename/duplicate/delete/new) | ⬜ Gap | — |
| Danger zone — reset board | ⬜ Gap | — |
| Default new-board behaviour (lazy write) | 🧪 Unit | `boardConfig.test.ts` (defaults) |
| Migration (version too high / too low) | 🧪 Unit | `articleCodec.test.ts` |

## settings.md
| Section | Status | Where |
|---|---|---|
| Access — open from rail gear | ✅ E2E | `settings.spec.ts` |
| Layout (sections, Save/Cancel footer) | ✅ E2E | `settings.spec.ts` |
| Connection — Test connection | 🧪 Unit | `youtrack.test.ts` (getCurrentUser), `errors.test.ts` |
| AI — keys / model fields / test | 🧪 Unit | `errors.test.ts` |
| Jira — profile fields, Test connection, Save to YouTrack (VERM-20) | ✅ E2E | `jira-settings.spec.ts` (fake Jira: classic probe result + detected cloudId, rejected token, invalid profile, seeded profile); probe logic 🧪 `jira.test.ts` |
| Jira — read-only list of my open issues (VERM-21) | ✅ E2E | `jira-list.spec.ts` (key, summary, status, priority from fake Jira; not-set-up state → Settings); paging + transform 🧪 `jira.test.ts`, `jiraIssue.test.ts` |
| Runway metadata store — Jira Focus / rank / Why now in local SQLite (VERM-37) | ✅ E2E | `runway-store.spec.ts` (Jira entry survives relaunch; duplicate rank and bare ID refused, via IPC); stores and rules 🧪 `runwayStore.test.ts`, `runway.test.ts`, `runwayDb.test.ts` |
| Runway snapshot export — whole database via SQLite online backup, Settings → Advanced (VERM-50) | ✅ E2E | `runway-snapshot.spec.ts` (stubbed save dialog; snapshot passes integrity_check, application_id, schema version, row counts across two workspaces; cancel writes nothing; existing file refused and untouched); service 🧪 `runwaySnapshot.test.ts` (consistency under concurrent writes, no overwrite, symlink/live-db refusal, failure cleanup) |
| Runway snapshot import — preview, confirm, automatic backup, transactional replace, Settings → Advanced (VERM-51) | ✅ E2E | `runway-snapshot-import.spec.ts` (stubbed open dialog; preview shows export time as not recorded, file mtime labelled as file metadata, schema version, snapshot vs current counts, backup folder; confirm restores both workspaces and writes one verified backup; cancel changes nothing; non-snapshot refused; file changed after preview refused; overlapping preview/confirm/cancel during a held import refused and its staged copy kept); lifecycle 🧪 `runwayImportSession.test.ts` (race reproduction, second preview/window, duplicate confirm, cancel, failure cleanup); service 🧪 `runwayImport.test.ts` (corrupt/foreign/newer/mismatched schemas refused, live constraints enforced, mid-replace failure rolls back, failed backup aborts, backup restorable, live change after backup refused, busy, post-commit verification failure, retention of newest 10 and safe pruning, write gate ordering) |
| File ▸ Backup… — application state to a timestamped ZIP (VERM-271) | ✅ E2E | `backup.spec.ts` (application menu keeps Edit/View/Window; stubbed save dialog and message box; populated installation → ZIP with manifest, both databases passing integrity_check, checksums matching; synthetic secrets in safeStorage, a token file and a token command absent; the success message and the manifest's first exclusion carry the credential warning; standard `unzip -t`; cancel writes and shows nothing; unwritable destination reports and leaves nothing); service 🧪 `backupArchive.test.ts` (file list and order, absences, byte-exact files, state copy accepted by the VERM-175 restore verification, Runway copy accepted by the snapshot import inspection, 0600, YouTrack statement by storage mode, a secret embedded in a credential-source command is carried and the manifest says so, failure before rename leaves an existing file byte-identical, not-a-regular-file and uncopyable database refused, stale staging removed, manifest parser refusals); menu 🧪 `applicationMenu.test.ts` |
| File ▸ Restore… — validate a backup ZIP, confirm, replace through the existing restore paths, restart (VERM-272) | ✅ E2E | `restore.spec.ts` (backup in one isolated installation restored into a second through stubbed open dialog and confirmation: confirmation names time, version, storage mode and the YouTrack statement; Runway rows and settings files match the backup, state database intact with its backup marker cleared, pre-recovery and Runway backups kept, staging removed, while the result is shown the window asks for a Runway edit, a setting and a layout save, none of which reaches the restored data or delays the quit; the app quits and starts again on the restored data; in an AppImage the restart runs the original file with the same command line (a recording script stands in for it); cancel at the confirmation or the file dialog and a damaged archive change nothing; the storage marker is never written; the confirmation carries the credential warning (encrypted store and secret files excluded, configuration may hold secrets in credential-source commands, unencrypted, restore only trusted archives) and no claim that secrets are never in a backup; while one restore waits for its confirmation a second Restore… and a Backup… are refused with a message and write nothing); service 🧪 `backupRestore.test.ts` (round trip through a real StateStore and the snapshot import; corrupt and truncated ZIP, missing file, checksum mismatch, traversal, absolute, folder, unknown and link entries, newer state and Runway schemas, damaged database, newer-build storage file, unknown manifest — each leaves the destination unchanged; held worklog blocks; before decompression: duplicate names exact and normalized, too many entries, per-entry, manifest and aggregate declared sizes, sizes differing from the manifest; an entry expanding past its declared size; storage mode transitions refused both ways, machine-local to machine-local keeps the marker; stale confirmation: backup file changed or gone, extracted copy changed, a settings file or the marker changed, a lock taken — each refuses with nothing changed; a file edited during the apply is not overwritten; a lock held refuses at prepare; failure reports: what was applied and put back, a failed put-back reported as not put back, an uncertain state replacement; until the app exits, queued writes, ungated settings saves and state database work never reach the restored data, closing the databases does not wait for them, a failed restore that restarts holds them too, and one put back lets them go ahead; one exclusive gate turn for the whole apply and its report (a write requested meanwhile never lands in between; a write queued before the turn refuses it inside the turn; a timer found inside the turn refuses; recovery under the held gate only through withHeldGate); failures after a replacement: a Runway import failing after commit put back from its pre-import backup and verified, that put-back failing reported with the kept copy, an unestablished Runway result put back, a settings file replaced before its step failed put back and verified, one that cannot be put back reported with its kept copy; a standard `zip` repack is read); restart target and arguments 🧪 `relaunch.test.ts`; ZIP reader 🧪 `backupZip.test.ts`; one-at-a-time 🧪 `localDataOperation.test.ts` |
| Per-workspace configuration articles — `_vermilian-ws-<id>` discovery, read, create, update (VERM-43) | ✅ E2E | `workspace-articles.spec.ts` (two workspaces independently, two-machine merge and same-field conflict, unknown fields kept, duplicates refused and left alone, via IPC); merge, stale-write retries and create race 🧪 `workspaceMerge.test.ts`, `workspaceArticles.test.ts` |
| Migration from `_vermilian-config` and the Jira profile article to per-workspace articles (VERM-44), run only inside activation (VERM-53) | ✅ E2E | `workspace-storage-activation.spec.ts` (startup migrates nothing, preview writes nothing, Jira workspace only when named, originals unchanged); conflicts, duplicates, invalid sources, secrets and current-source reads 🧪 `workspaceMigration.test.ts` |
| Per-workspace storage activation and return to legacy storage (VERM-53) | ✅ E2E | `workspace-storage-activation.spec.ts` (Settings activation after confirmation, verified private backup, an unsaved legacy edit saved and verified first or activation refused, incomplete migration and unresolvable credential leave legacy authoritative, a legacy machine blocked after another activated, board settings and dismissals isolated per workspace, return refused after a change or an older client's write, allowed without one); two-machine generations, fresh marker check on every write, races and every failure path 🧪 `storageActivation.test.ts`; pending, failed, retrying, unverified and overlapping legacy saves 🧪 `articleConfig.test.ts` |
| Shared project membership (VERM-134) | ✅ E2E | `shared-membership.spec.ts` (turned on in Settings after confirmation: marker schema 2, no workspace rewritten; a project added to a second workspace stays in the first; survives a restart; removed from one workspace only, from the rail menu; separate board settings per workspace; local Runway data kept; without it, a project in two workspaces is still refused; turning it off refused while shared); older clients refusing to write under schema 2 🧪 `storageActivation.test.ts` (runs the marker code as shipped v1.3.0–v1.9.0), enable/disable and the verified backup 🧪 `storageActivation.test.ts`; workspace-scoped operations 🧪 `workspaceMembership.test.ts`; the layout plan 🧪 `workspaceLayout.test.ts` |
| Per-reference credentials: configure, check, fail closed, legacy references untouched (VERM-45) | ✅ E2E | `credential-refs.spec.ts` (status lists legacy refs and reports sources as booleans only — no command text or path, file source resolves without returning the value, broken source stops, no reference is unavailable, legacy refs and `saveConfig` cannot change per-reference sources, via IPC); command/file/blob success and failure, no fall-through, value checks, isolation, safe messages and status/check never disclosing source details 🧪 `credentialResolver.test.ts`, `credentialSources.test.ts`, `credentialRefs.test.ts`, `config.test.ts` |
| Project list: every failure typed and named, never an empty list; recovery and membership protection (VERM-233) | ✅ E2E | `projects-credential-unavailable.spec.ts` (missing, unbound and failed-source references, 401, 403, no answer and 5xx told apart over IPC and in the banner, rail and Settings for the workspace and its reference; a genuine empty list is no failure; Jira workspace isolated; both Priority Desk modes fail and recover; a synthetic token stored against its reference, the tracker context moved, every view recovered without a restart; a configured source never outranked by a stored token; a reference bound in the workspace editor; membership refused by Save and Save and quit while the list is unknown, ticks and persisted membership kept, saved once the list is back; a reference bound to another YouTrack, Jira or Anthropic refused by the main process on save (editor and IPC, update and create) and before any connection, with no tracker read made (each fake read attributed to the reference its stand-in token names and the server it went to, VERM-146; a read begun while a switch is still being written, held deterministically, is shown to be the previous workspace's own), while sharing on the same tracker and a new binding are allowed; the editor under machine-local storage, state database only, no configuration article read or written, revision and concurrent-edit merge; OpenBao-selected advice with no token entry; Save and Save and quit refused during a held list read over a cached one; the binding is checked at the write boundary under both storage modes: two concurrent bindings of one reference to different trackers, where exactly one saves and the refused workspace is unchanged; concurrent same-tracker bindings, where both save; a stale edit merged onto a moved workspace, which is refused and leaves it unchanged; a stale editor choosing a reference no workspace uses yet, after a concurrent move, refused under both storage modes with document and revision unchanged and no read made with that reference's token (a positive control shows its token once deliberately bound), while a stale rename still merges and a deliberate binding for the current tracker saves; the legacy Settings credentials only where their tracker is established: per-workspace `jira-1` matching the Settings Jira profile, mismatched or with no profile (refused before resolution); machine-local `jira-1` unresolved with no configuration article read, recovered through a site-specific reference; machine-local `youtrack-1` matching, mismatched and with an unknown Settings server) — the secure-storage stand-in (`VERMILIAN_E2E_SECURE_STORAGE`) exists only in an e2e build, proven absent from a release package by `release-recorder-isolation.spec.ts`; classification, credential detail, binding rules, failure model, advice, readiness and save refusal 🧪 `ticketAvailability.test.ts`, `credentialRefs.test.ts`, `trackerIdentity.test.ts`, `jiraConnection.test.ts`, `workspaceYouTrack.test.ts`, `workspaceStore.test.ts`, `workspaceArticles.test.ts`, `projectsUnavailable.test.ts` |
| Move workspaces to this computer: preflight refusals, verified migration source (legacy cache or its absence), preview of every workspace with reason, credential, project count and local data; invalid active workspace stops; selection rules (VERM-251) | ✅ E2E | `workspace-move-preview.spec.ts`; unit `migrationSource.test.ts`, `machineLocalMigration.test.ts` |
| Move workspaces to this computer: confirmed apply from the saved source, commit point, no article read afterwards; process killed (SIGKILL) at each step boundary, then the next start's recovery banner: Complete, Discard and Leave unresolved before the commit point, verified finish (storage file not rewritten) after it; Complete refused before the commit point when the active workspace is one the move does not bring (Discard still works); a window opened before startup finishes a committed move shows it without a reload (VERM-252) | ✅ E2E | `workspace-move-apply.spec.ts`; unit `workspaceMigrationApply.test.ts` |
| An import's project association as a coordinated local operation (`local.import-association`) and its recovery (VERM-146) | ✅ E2E | `runway-import-association.spec.ts` (machine-local, through the e2e-only hook until VERM-147 wires Apply: adds only missing projects, one operation ID, unlocked afterwards, a repeat records nothing, no tracker write; process killed (SIGKILL) after the membership step: complete at the next start; before it: workspace locked, ordinary saves refused, Discard removes nothing it did not add); every kill point with a Runway step, Complete, Discard, conflicts, Leave unresolved; membership provenance (state schema v5, ADR-0015 D13): only memberships the operation added are recorded, Discard removes only proven, unchanged ones, independently added, moved, removed-and-re-added, unproven or invalid-provenance memberships and missing or invalid workspaces are reported conflicts with nothing removed, interrupted and repeated recovery, atomic membership and provenance writes, v4 to v5 migration with no inferred provenance and older-build refusal 🧪 `importAssociation.test.ts`; rollback tooling refuses a schema-4 target on schema-5 data 🧪 `scripts/rollback.test.sh` Review corrections (unit, `importAssociation.test.ts`, `rollback.test.sh`): membership items and provenance bound to the tracker kind and normalised server (identical project and folder IDs on another server are another membership; Complete and Discard refuse after a tracker change; INSERT OR REPLACE keeps no provenance; a rename keeps it); provenance checked against its operation's journal image; v5 triggers verified on open and on backup verification; salvage keeps only verifiable provenance and reports rejected and unverifiable rows; restore removes unproven rows; inventory and retirement apply the rollback scripts' state-schema rule (`rc_build_compatible`). Final corrections: salvage takes no provenance at all from a damaged database whose provenance triggers are missing or altered (reported as unverifiable with the reason; a membership removed and re-added meanwhile is not removed by Discard); `retire-builds.sh --apply` reads the actual state schema, refuses when it cannot, and `--state-schema` only plans or makes the check stricter. |
| One active workspace per machine; switching with a running timer asks Stop timer or Cancel (VERM-46) | ✅ E2E | `workspace-switch.spec.ts` (switching changes the board; the choice is stored locally in `active-workspace.json` and survives a relaunch, never written to `_vermilian-config`; Cancel keeps the workspace and the timer; Stop timer logs then switches; per-workspace storage behind the e2e-only gate switches the backend context, YouTrack board shown, Jira board reported unavailable); resolution order, board availability and non-secret backend context 🧪 `activeWorkspace.test.ts` |
| Quick workspace switches — the last choice wins; a failed one shows its message (VERM-160) | ✅ E2E | `workspace-switch-race.spec.ts` (A to B to A, B then C, waiting choices, refused and thrown switches, a newer choice pending, a running timer); 🧪 `workspaceSwitchQueue.test.ts` |
| Damaged settings file and workspace layout cache — nothing overwritten, recovery actions, no default layout shared (VERM-166) | ✅ E2E | `settings-recovery.spec.ts` (banner, refused saves, Try again, Restore, confirmed defaults, mid-session damage, missing settings; layout cache damaged with and without a shared layout, offline); write, flush, rename, read and unlink failures, permissions, interrupted recovery 🧪 `atomicFile.test.ts`, `settingsRecovery.test.ts`, `workspaceConfig.test.ts` |
| Configuration article identity, stand-up notes, per-workspace entries — no unrelated article written, no notes lost, no other workspace's entry undone (VERM-167) | ✅ E2E | `safe-saves.spec.ts` (simulated YouTrack servers: wrong remembered id, server change, two matches; stand-up saves at once and refused; stale copy, reset); 🧪 `articleIdentity.test.ts`, `standup.test.ts`, `activeWorkspace.test.ts`, `credentialFiles.test.ts`, `workspaceSettings.test.ts` |
| Timer & Pomodoro inputs | ⬜ Gap | — |
| Daily notes folder (Browse picker) | 🚫 Out of harness | OS dialog |
| Appearance — theme switch | ✅ E2E | `theme.spec.ts` (dark toggle) |
| Advanced — reset to defaults / open config folder | ⬜ Gap / 🚫 (open folder) | — |
| Cancel returns to board + discard-unsaved-credentials guard | ✅ E2E | `settings.spec.ts` |
| Save persists config + returns to board | ✅ E2E | `settings.spec.ts` (change → Save → reopen; "Settings saved" toast flashes before close → manual) |
| Credential storage (safeStorage, fail-closed) | 🚫 Out of harness | keyring |
| Friendly error messages | 🧪 Unit | `errors.test.ts` |

## workspace-runway.md — end-to-end acceptance scenarios (VERM-75)

Each scenario of the spec's *End-to-end acceptance* list, and the test that asserts it. ⚠ **Partial**
marks a scenario only part of which an automated test asserts; the rest is named. Scenarios 6, 7
and 14 are mapped elsewhere (6 and 7 in `all-tasks-sort.spec.ts` and `kanban-sort.spec.ts`; 14
below).

| # | Scenario | Status | How |
| --- | --- | --- | --- |
| 1 | Import: the example gives a workspace with #1..5 in file order, the section and notes in place, READ-9 unscheduled, no project moved; Cancel leaves the database byte-identical | ✅ E2E | `runway-markdown-import.spec.ts` "the section 5 example: a proposed workspace with #1..5, its section and notes, READ-9 unticked; Cancel writes nothing" (byte-identical database); `runway-markdown-apply.spec.ts` "per-workspace storage: the section 5 example is applied after a backup…; no project moves" and "legacy storage: the example is applied as a new workspace…" |
| 2 | Repeat import: after moving READ-20 to #1 and adding a key, existing positions stay, the new key is offered at the end, nothing is removed | ✅ E2E | `runway-markdown-apply.spec.ts` "spec 2: … the whole earlier sequence stays a prefix and only the new key is appended" (also every *Already scheduled as* label says #1) |
| 3 | Reorder: dense 1..N after up, down, *Move to #N*, typed #, drag, remove, re-add, from the Runway view, All tasks or the detail panel; a randomized unit test | ✅ E2E + 🧪 | `runway-reorder.spec.ts` "a YouTrack Runway: up, down, Move to #N, typed #, drag and Remove keep it dense…"; `runway-number-cell.spec.ts` "YouTrack: the column shows each Runway #… the popover adds, moves and removes" (All tasks); `runway-detail.spec.ts` "YouTrack: add at #N, move, remove and add at end from the panel…" (re-add); 🧪 `runwayItemStore.test.ts` "randomized sequence" |
| 4 | Membership: READ-14 at #3 and #1 in two workspaces, each keeps its own position, project ownership unchanged | ⚠ Partial | 🧪 Unit only for the two positions: `runwayItemStore.test.ts` "one ticket holds different positions in two workspaces". No e2e puts one ticket on two workspaces' Runways. Projects unchanged by an import: `runway-markdown-apply.spec.ts` (section 5 tests) |
| 5 | Sorts: Runway # puts unnumbered last both ways; priority follows tracker order across the list; ID sort across the list | ⚠ Partial | `all-tasks-sort.spec.ts` "each sort in both directions orders All tasks as one flat list…" and "Tracker priority follows each project's configured bundle…" (YouTrack); `kanban-sort.spec.ts` "each sort orders the cards within each column by the All tasks sort, priority by each project's own scheme" (Jira). The `OPS-956` → `OPS-4089` ascending order (and its reverse) is 🧪 unit only: `runwaySort.test.ts` "compares the project prefix as text and the final number numerically" and "descending reverses each sequence" |
| 8 | Blockers: resolving SYNC-3 turns READ-14 Ready without reordering; PLAT-40 stays external on SYNC-7 | ✅ E2E | `runway-blockers.spec.ts` "blocked, external, resolved after Refresh with the order unchanged"; own status shown, and Waiting told apart from Blocked, after Refresh: "a status moved from BLOCKED to In Progress shows after Refresh while the prerequisite is open (VERM-267)" |
| 9 | Order conflict: SYNC-3 below READ-14 is flagged; nothing moves without a click | ✅ E2E | `runway-blockers.spec.ts` "an order conflict is flagged, nothing moves until Move prerequisite above is clicked" |
| 10 | Desk unchanged: existing Desk specs pass unmodified; promoting never changes a position | ⚠ Partial | `runway-desk.spec.ts` "Desk cards and Choose next candidates show the Runway #; promoting and demoting never move it". "Unmodified" is a property of the diffs, not a test: the existing `priority-desk*.spec.ts` and `jira-priority-desk.spec.ts` pass in the full suite |
| 11 | Credentials: refused shows *Not readable*, 404 shows *Missing or not readable*, no other credential is used | ⚠ Partial | `runway-view.spec.ts` "a YouTrack Runway: stored order, ticket states…" (*Missing or not readable*). *Not readable* and "no other credential" are 🧪 unit only: `runwayTicketFetch.test.ts` "an unreadable ticket yields Not readable, and no other credential is resolved or used" |
| 12 | Restart: order, sections, notes and remembered sort identical after quit and relaunch | ✅ E2E | `runway-reorder.spec.ts` and `runway-view.spec.ts` (order, sections and notes across a relaunch); `all-tasks-sort.spec.ts` "each workspace remembers its own sort across a relaunch…" |
| 13 | Snapshot restore: an exported snapshot restores the order exactly, a version 1 snapshot is accepted, a backup is written first | ✅ E2E | `runway-snapshot-import.spec.ts` "previews, backs up, and restores every workspace" and "migrates a live v1 database, then imports a v1 snapshot with the cannot-tell warning" |
| 15 | Zero-project All tasks: five Runway tickets listed once each, sorted correctly by Runway #, tracker priority and ticket ID, both directions | ⚠ Partial | `runway-all-tasks.spec.ts` "YouTrack, no projects: … each once in All tasks" and "Jira, no projects or boards: the Runway tickets show once…" (listing). Sorting a zero-project workspace is not e2e-tested; the sort rules are 🧪 `runwaySort.test.ts` |
| 16 | Repeat import of an unchanged file adds nothing and changes no Runway # | ✅ E2E | `runway-markdown-apply.spec.ts` "spec 16: … Nothing new to add, Apply disabled, rows and backups unchanged" |
| 17 | Transfer warning: an older snapshot shows the exporting computer and the newer-local-changes warning; a version 1 snapshot shows *Version 1 — will be upgraded*, *Not recorded (version 1 snapshot)* and the cannot-tell warning | ✅ E2E | `runway-snapshot-import.spec.ts` "restores a populated v2 snapshot from another computer, warning first about newer local changes" and "migrates a live v1 database, then imports a v1 snapshot with the cannot-tell warning" |
| 18 | Repeated headings and notes: two `### Later` sections each with the same note import as two of each; a second import adds nothing | ✅ E2E | `runway-markdown-apply.spec.ts` "spec 18: two Later sections each holding the same note import as two of each, and a second import adds nothing" |
| VERM-280 | Clearing, replacing and adding to a Runway keep the workspace's project associations; a ticket left out of the Runway stays in All tasks through its project; persisted across refresh and restart; no tracker write | ✅ E2E | `runway-membership.spec.ts`: per-workspace and machine-local, one and two projects, and legacy shared configuration (Clear, Replace, Add, refresh, restart, the persisted record read after each step). Also "no project associated": a workspace with no project lists Runway tickets in All tasks only through the Runway, so an omitted ticket leaves it and nothing is removed (the reported symptoms) |

## workspace-runway.md — Markdown export (VERM-279, engine VERM-278)

| Criterion | Status | How |
| --- | --- | --- |
| Export Markdown… beside Import; the whole Runway in Runway order with the Affected host filter active; Save As suggests `<workspace>-runway-YYYYMMDD-HHMMSS.md` and confirms a replacement; success shows path, counts and omitted field kinds | ✅ E2E | `runway-markdown-export.spec.ts` "beside Import; the whole Runway with a filter active; …" |
| Re-import of the exported file into a second workspace reproduces the Runway | ✅ E2E | same test (kind, order, depth, text, identity); round trip of every escaping and depth fixture through Replace in `src/main/services/runwayMarkdownExport.test.ts` |
| Tracker unavailable: export succeeds, no tracker read; Cancel writes nothing; a read-only folder leaves the existing file intact and shows why | ✅ E2E | `runway-markdown-export.spec.ts` "offline: …" |
| Per-workspace storage with the configuration articles unreadable: export after a good reading keeps name and links; from a cold start the Runway entry stays and tickets are keys; tabs in a note kept | ✅ E2E | `runway-markdown-export.spec.ts` "per-workspace storage with the configuration articles unreadable: …"; every source and refusal in `src/main/services/runwayMarkdownExport.test.ts` |
| `.md` added to the typed name asks before replacing the file of that name | ✅ E2E | `runway-markdown-export.spec.ts` ".md added to the typed name asks …" |
| Save As opens in `~/tmp` when it is a folder; in Documents when it is absent or a file; `~/tmp` never created; suggested name unchanged (VERM-291) | ✅ E2E + Unit | `runway-markdown-export.spec.ts` "Save As opens in ~/tmp …"; the choice in `src/main/services/markdownExportFolder.test.ts` |
| A YouTrack internal ID, leading tabs and carriage returns through export and import | ✅ Unit | `src/main/services/runwayMarkdownExport.test.ts`, `src/main/services/runwayImportMatch.test.ts` |
| Refused while locked; database byte-identical; workspace isolation; credential exclusion | ✅ Unit | `src/main/services/runwayMarkdownExport.test.ts` |
| No agent, tmux or ConTower | ✅ E2E | `runway-process-boundary.spec.ts` step 6 `runwayMarkdownExport` |

## workspace-runway.md — Find on Runways (VERM-281)

| Criterion | Status | How |
| --- | --- | --- |
| A YouTrack or Jira key lists every Runway holding it with workspace, tracker, Runway # and section; "not on any Runway" when none | ✅ E2E + Unit | `runway-locate.spec.ts`; both trackers with the same key text, case-insensitivity: `src/shared/runwayLocate.test.ts` |
| Selecting a result opens that workspace's Runway with the row scrolled into view and highlighted | ✅ E2E | `runway-locate.spec.ts` (switch, `data-runway-focus`, in viewport) |
| Task detail shows the On Runways list | ✅ E2E | `runway-locate.spec.ts` (YouTrack panel); the Jira panel uses the same component |
| Filtered-out rows, quarantined or unreadable workspaces, unreadable references reported | ✅ E2E + Unit | filter note and hidden-row jump in `runway-locate.spec.ts`; quarantined, unlisted, locked and malformed in `src/main/services/runwayLocate.test.ts` and `src/shared/runwayLocate.test.ts` |
| No Runway, filter or sort changed; no tracker read | ✅ E2E + Unit | `runway-locate.spec.ts` (stored rows, `runwayHostFilters`, ticket reads); database byte-identical in `src/main/services/runwayLocate.test.ts` |
| No agent, tmux or ConTower | ✅ E2E | `runway-process-boundary.spec.ts` step 7 `runwayLocate` |

## workspace-runway.md — ConTower boundary (VERM-106, spec e2e 14)

| Criterion | Status | How |
| --- | --- | --- |
| Runway, sort and import actions start no agent, send no input to tmux and never invoke ConTower; a shell-command credential still reads tickets | ✅ E2E | `runway-process-boundary.spec.ts`: the e2e-only recorder (`main/e2eProcessRecorder.ts`) sees every process launch and every `openPath`/`openExternal`; only the configured credential command is allowed, matched by its SHA-256. No command text is recorded: a shell-string launch is labelled `shell`, a direct launch by its plain basename only. The recorder and its debug methods exist only in a package built with `VERMILIAN_E2E_BUILD=1`, which `pnpm test:e2e` always packages (`e2e/package-e2e-build.sh`); a release package contains neither, even when launched with `VERMILIAN_E2E=1` — checked by `release-recorder-isolation.spec.ts` through `pnpm test:release-isolation`. The fake YouTrack accepts ticket reads only with the token that command prints (`VERMILIAN_E2E_YT_REQUIRE_TOKEN`), so a fresh read in the observation window proves the command ran, the tracker accepted its token and the summary appeared. Each step waits for its action, then fails on any other launch. Only the credential resolver and the recorder may load `child_process` 🧪 `processBoundary.test.ts`, which also proves the recorder is inert outside e2e and records no command text |

Each handler and the step of `runway-process-boundary.spec.ts` that exercises it:

| Handler (IPC) | Step |
| --- | --- |
| `runwayItemsAddByReference` | 1. fresh ticket read (the Runway's Add box), and 2. `runwayItemsAddByReference` (a link) |
| `runwayItemsResolve` | 1. fresh ticket read, and 2. `runwayItemsResolve` |
| `runwayItemsList` | 2. `runwayItemsList` |
| `runwayItemsAddIssue` | 2. `runwayItemsAddIssue`, and 4b. `runwayItemsAddIssue (Jira, outside its projects)` |
| `runwayItemsAddIssueAtNumber` | 2. `runwayItemsAddIssueAtNumber` |
| `runwayItemsAddSection` | 2. `runwayItemsAddSection` |
| `runwayItemsAddNote` | 2. `runwayItemsAddNote` |
| `runwayItemsMove` | 2. `runwayItemsMove` |
| `runwayItemsMoveToNumber` | 2. `runwayItemsMoveToNumber` |
| `runwayItemsMoveUp` | 2. `runwayItemsMoveUp` |
| `runwayItemsMoveDown` | 2. `runwayItemsMoveDown` |
| `runwayItemsAddIssueAbove` — the blocker's **Add to Runway** | 2. `runwayItemsAddIssueAbove (Add to Runway)` |
| `runwayItemsMoveAbove` — **Move prerequisite above** | 2. `runwayItemsMoveAbove (Move prerequisite above)` |
| `runwayItemsRemove` | 2. `runwayItemsRemove` |
| `youtrackPriorityOrders` | 3. `youtrackPriorityOrders` (asserts READ's own order), and the All tasks Tracker priority sort |
| `jiraPriorityOrders` — a Runway card from outside the Jira workspace's projects | 4b. `jiraPriorityOrders, from the Jira All tasks board’s Tracker priority sort`, and `jiraPriorityOrders, called directly` (asserts PLAT's P1, P2, P3) |
| All tasks sort (Runway #, Tracker priority, Ticket ID, direction, clear; remembered locally) | 3. All tasks sort |
| `runwayMarkdownOpen`, `runwayImportMatch`, `runwayMarkdownApply` (new workspace) | 4. `runwayMarkdownOpen, runwayImportMatch, runwayMarkdownApply (new workspace)` |
| `runwayImportIdentify`, `runwayMarkdownApply` (repeat import into a Runway with rows) | 4. `runwayImportIdentify and runwayMarkdownApply (repeat import …)` |
| `runwayImportMatch`, `runwayImportIdentify` (called directly) | 4. `runwayImportMatch and runwayImportIdentify, called directly` |
| `runwayExportSnapshot` | 5. `runwayExportSnapshot` |
| `runwayImportPreview`, `runwayImportCancel` | 5. `runwayImportPreview and runwayImportCancel` |
| `runwayImportPreview`, `runwayImportConfirm` | 5. `runwayImportPreview and runwayImportConfirm` |
| `runwayMarkdownExport` — **Export Markdown…** (VERM-279) | 6. `runwayMarkdownExport` |
| `runwayLocate` — **Find on Runways** (VERM-281) | 7. `runwayLocate` |

The `runway:get` / `runway:update` / `runway:list` handlers are the Jira Priority Desk's `runway_entry` (VERM-37), not the Workspace Runway, and are outside this criterion.

## work-in-contower.md — version 2, resume (VERM-131)

A fake ConTower on an owner-only Unix socket answers from the contract fixtures; `health-v2.json` makes it list version 2.

| Criterion | Status | How |
| --- | --- | --- |
| A ConTower that lists only version 1 is asked in version 1 | ✅ E2E | `work-in-contower.spec.ts` "YouTrack panel: only a click sends…" 🧪 `contowerClient.test.ts` |
| `resumed` shows the host and lane, with no dialog; the request is version 2 | ✅ E2E | `work-in-contower.spec.ts` "version 2: a resumed answer names the host and lane…" |
| The session chooser lists each session (label, times, host, directory, branch); Resume sends the picked session linked to the request that asked; Start fresh sits beside; Cancel and Escape send nothing | ✅ E2E | `work-in-contower.spec.ts` "choose-session: …" (YouTrack) and "Jira panel, version 2: …" 🧪 `outcomeView.test.ts` |
| `session-unavailable` lists every missing piece and offers Start fresh; Cancel and Escape send nothing | ✅ E2E | `work-in-contower.spec.ts` "session-unavailable: …" (YouTrack) and "Jira panel, version 2: …" |
| A resume choice is never sent to a version 1 ConTower | 🧪 Unit | `contowerClient.test.ts` "never sends a resume choice to a version 1 ConTower" |

## create-task.md
| Section | Status | Where |
|---|---|---|
| Open form (New task button / modal / Esc dismiss) | ✅ E2E | `create-task.spec.ts` |
| Validation — Summary required (Create disabled) | ✅ E2E | `create-task.spec.ts` |
| Validation — URL format | ✅ E2E | `create-task.spec.ts` (bad Ticket link blocks Create) |
| Submission — happy-path create | ✅ E2E | `create-task.spec.ts` |
| Per-project Status/Priority/Category options and defaults; no assumed "To do"; blank omitted from POST (VERM-115) | ✅ E2E | `create-task-field-discovery.spec.ts`; derivation 🧪 `createFieldOptions.test.ts`, `formOptions.test.ts` |
| Project switch — choices kept or cleared and flagged; late answer for the previous project ignored | ✅ E2E | `create-task-field-discovery.spec.ts` |
| Field read failure keeps the draft and offers Retry | ✅ E2E | `create-task-field-discovery.spec.ts` |
| Main-process recheck — invalid value, absent field, other workspace: zero create requests | ✅ E2E | `create-task-field-discovery.spec.ts`; 🧪 `createTask.test.ts` |
| Ambiguous `({1})` refusal explained, Refresh project options | ✅ E2E | `create-task-field-discovery.spec.ts`; 🧪 `createFieldOptions.test.ts` |
| Inbox default category | 🧪 Unit | `formOptions.test.ts` (only when the project offers INBOX) |
| Date time entered auto-stamp, only for a compatible project field (VERM-115) | 🧪 Unit | `createTaskDateTimeEntered.test.ts` (client JSON body: date-and-time, date, absent, incompatible); `youtrack.test.ts` |
| Bound to the originating workspace — a switch during AI extraction cancels the matched-project read; no create (VERM-115) | ✅ E2E | `create-task-field-discovery.spec.ts` (per-workspace, two YouTrack references); 🧪 `createTask.test.ts` |

## create-task-ai.md
| Section | Status | Where |
|---|---|---|
| Entry point / gating (disabled without key) | ⬜ Gap (gating) | — (e2e always seeds a key) |
| Input → Generate → review → create (happy path) | ✅ E2E | `ai-create.spec.ts` (fake Claude) |
| Clarification path (too-vague input) | ✅ E2E | `ai-create.spec.ts` |
| Known project's values given to Claude; invalid suggestion cleared and flagged; identified project validated before review (VERM-115) | ✅ E2E | `create-task-field-discovery.spec.ts`; schema 🧪 `extractTool.test.ts` |
| Claude API call + JSON extraction | 🧪 Unit | `aiExtract.test.ts` (project match) |
| Error handling | 🚫 Out of harness | real-API failures |

## task-timer.md
| Section | Status | Where |
|---|---|---|
| Timer math (elapsed, total, format) | 🧪 Unit | `timer.test.ts` |
| Store state machine (start/pause/resume/advance/clear) | 🧪 Unit | `timer.test.ts` |
| Start (detail + row ▶) → focus overlay + countdown | ✅ E2E | `timer.spec.ts` |
| Pause / resume (PAUSED badge) | ✅ E2E | `timer.spec.ts` |
| Skip to break → break banner → skip break → back to work | ✅ E2E | `timer.spec.ts` |
| Stop & log (clears timer, "Logged N min" toast) | ✅ E2E | `timer.spec.ts` (fake worklog) |
| Auto phase completion on elapsed (time-based) | 🧪 Unit | `timer.test.ts` (driven by skip in e2e) |
| Worklog POST to YouTrack | 🚫 Out of harness | real worklog API |
| Quit protection / forced-exit recovery | 🚫 Out of harness | Electron lifecycle (exercised indirectly in afterEach) |
| Crash recovery and double logging — Settings with a timer running, genuine crash logged once, lost answer asked not re-posted, log after asking (VERM-168) | ✅ E2E | `timer-recovery.spec.ts` (worklogs counted in the fake across Stop, Settings and relaunch); overlapping saves and clears, failed clean-up after an accepted post, crash after acceptance, refused and lost answers, other running instances, write/rename/read/unlink failures 🧪 `timerCheckpoint.test.ts`, `timerCheckpoint.findings.test.ts` |
| Active-timer row badge | ✅ E2E | `timer.spec.ts` (▶ badge replaces play button) |

## standup-report.md
| Section | Status | Where |
|---|---|---|
| Task fetch + status bucketing/cutoff | 🧪 Unit | `youtrack.test.ts` (getIssuesForStandup) |
| Prompt assembly (sections, duration, omit-empty) | 🧪 Unit | `standupPrompt.test.ts` |
| Config → Generate → report render | ✅ E2E | `standup.spec.ts` (fake Claude) |
| Scope/window selectors, copy, save-to-file | 🚫 Out of harness | OS clipboard / file dialog |

---

## Remaining e2e-testable gaps (roadmap for the rest of 3.3)
Ordered by value. Each is reachable with the current fake harness (may need a `data-testid`).

1. ~~Quick-add task~~ — ✅ done (`quick-add.spec.ts`). (The spec's "Open full form ↗" link is not implemented yet, so it is not covered.)
2. ~~Inline chip-cell edit~~ — ✅ done (`inline-chip-edit.spec.ts`).
3. ~~Detail-panel inline field edit~~ — ✅ done (`detail-field-edit.spec.ts`).
4. ~~Create-task modal~~ — ✅ done (`create-task.spec.ts`). (URL-format validation still uncovered.)
5. ~~Group collapse/expand~~ — ✅ done (`board-toolbar-groups.spec.ts`).
6. ~~Toolbar presence~~ — ✅ done (`board-toolbar-groups.spec.ts`).
7. ~~Workspace folder rename / delete + rail collapse~~ — ✅ done (`workspace-folders.spec.ts`). (Folder move up/down still uncovered.)
8. ~~Settings view~~ — ✅ done (`settings.spec.ts`): open, sections, Cancel-to-board, discard guard. (Save→toast still uncovered — needs the E2E config-save path verified.)
9. ~~Board header project name + Inbox indicator~~ — ✅ done (`board-header.spec.ts`; added a "Team Inbox" fixture project).

**All roadmap gaps are filled**, and the previously-noted minor leftovers
(folder move up/down, settings Save persistence, create-task URL-format
validation, inline Due-Date picker, active-timer row badge) are now ✅ E2E.
The remaining ⬜ in the tables above (left-rail layout assertions, data-loading
Loader/Refresh/error banner, keyboard nav, column width input / colour editor /
views-tab / reset-board, Timer&Pomodoro inputs, Advanced reset, Inbox default
category, AI gating-without-key) are lower-value or out-of-harness — pick up
opportunistically.

The AI-create and stand-up happy paths now run against an in-memory **fake Claude**
(`src/main/api/fakeClaude.ts`, swapped in by `claudeClient.ts` under `VERMILIAN_E2E=1`),
so they are E2E-covered. The timer flow (start → pause/resume → skip to break → skip
break → stop & log) is E2E too — phase transitions are driven by the explicit Skip
controls, since the real durations are minutes long. Remaining out-of-harness criteria
(OS dialogs, keyring, the real worklog POST, real-API failures) are covered at the unit
level where the logic is pure, and otherwise belong to manual verification (`TESTING.md`)
until the fake harness grows fault-injection.

## Ticket availability (VERM-203)
| Section | Status | Where |
|---|---|---|
| One classification for YouTrack and Jira: 404, 403, 410, 401, 5xx, no answer, timeout; carried across IPC | ✅ E2E | `ticket-availability.spec.ts` (fake trackers fail chosen tickets via `VERMILIAN_E2E_TICKET_FAULTS`); every class and the IPC codec 🧪 `ticketAvailability.test.ts` |
| Failed Jira board-membership check never reads as "not in this workspace" | ✅ E2E | `ticket-availability.spec.ts`; 🧪 `jiraBoards.test.ts` |
| Failed Jira exact-key lookup keeps the text matches and reports the key | ✅ E2E | `ticket-availability.spec.ts`; 🧪 `jiraProvider.test.ts` |
| Runway behaviour unchanged on the shared rule | 🧪 Unit | `runwayTicketFetch.test.ts`, `runwayAddByReference.test.ts` (unchanged) |

## Ticket unavailable states, actions and isolation (VERM-204)
| Section | Status | Where |
|---|---|---|
| YouTrack panel: 404, 403, 410, 401, 5xx each with its own state and wording; Retry, Open in YouTrack, Keep; no Delete | ✅ E2E | `ticket-unavailable-panel.spec.ts`; wording 🧪 `unavailable.test.ts` (network and timeout wording unit only) |
| Retry is a fresh request and recovers | ✅ E2E | `ticket-unavailable-panel.spec.ts` "Retry is a fresh request…" (faults changed at run time, `debugSetTicketFaults`) |
| Remove local reference bound to one reference (workspace, tracker, Runway row, context): selecting another ticket, a workspace switch or a credential change closes it; nothing removed | ✅ E2E | `ticket-panel-safety.spec.ts`; 🧪 `unavailable.test.ts` (`sameRemovalBinding`) |
| A cancelled confirmation stays cancelled: delete (read fails, reads recover, no revival, new confirmation needed); Remove local reference (another ticket, saved row removed and re-added, workspace switch and back; no revival); no tracker write or local removal meanwhile | ✅ E2E | `ticket-panel-safety.spec.ts` "Cancelled confirmations stay cancelled" (`debugGetIssueWrites`, stored order) |
| A failed refresh after a successful read: kept, marked out of date and read-only only when unreachable; withheld after 403; Delete and Start timer off; delete confirmation closed on failure or context change | ✅ E2E | `ticket-panel-safety.spec.ts`; 🧪 `unavailable.test.ts` (`keepsLastRead`). Jira's panel replaces what it read with the failure (no retained state) |
| All tasks: a project failing to refresh is shown even with its list cached; list marked out of date (unreachable) or withheld (403) | ✅ E2E | `ticket-panel-safety.spec.ts` |
| Wrong-tracker Runway reference: named, kept in place, never opened, no read through this workspace's tracker | ✅ E2E | `ticket-panel-safety.spec.ts` (`debugGetTicketReads`) |
| Remove local reference: saved Runway rows only, confirmation names local SQLite, Cancel and Keep change nothing, no tracker write | ✅ E2E | `ticket-unavailable-panel.spec.ts` (YouTrack and Jira; `debugGetIssueWrites` counts fake YouTrack ticket writes; the Jira client has no write methods); 🧪 `unavailable.test.ts` |
| Unreadable Runway rows open the panel; order and references survive a read failure, a retry and a restart | ✅ E2E | `ticket-unavailable-panel.spec.ts`, `runway-view.spec.ts` |
| All tasks: a failed project read is a failure with Retry; unreadable Runway references named (YouTrack and Jira) | ✅ E2E | `ticket-unavailable-panel.spec.ts`; 🧪 `allTasks.test.ts` |
| Tracker context: a workspace switch or credential change moves it on; a late response is discarded; an old context is refused; no error reused across contexts; the panel re-reads after a switch | ✅ E2E | `ticket-unavailable-panel.spec.ts` "Tracker context isolation" (late reads held and released, `debugHeldTicketReads`); 🧪 `trackerContext.test.ts` (successful and failed reads, a change during connection resolution) |
| Credential saved in Settings (YouTrack and Jira): late successes and failures discarded; old context refused with no tracker read; cached panel data not shown; replacement used: fewer permissions → 403, revoked → 401 | ✅ E2E | `credential-change-isolation.spec.ts` (synthetic tokens, `debugGetTicketReads` labels each read's token kind) |
| A Jira provider build in flight when the credential or the workspace's connection changes (completes or fails later): never used, observed or cached; never removes the replacement; never rebuilt from the old connection settings, also when no replacement exists yet (superseded); no request with the old credential | ✅ E2E | `credential-change-isolation.spec.ts` (fake token probe held, `probe:jira`); 🧪 `jiraProviderCache.test.ts` |
| Tracker instance or storage-mode change moves the context on | 🧪 Unit | `trackerContext.test.ts` (no e2e fixture has a second YouTrack server) |
| Jira token rotated **outside** Vermilian behind the same reference | ⚠ Characterization (deferred to VERM-138) | `credential-change-isolation.spec.ts`, last test: the cached provider keeps the old token until a request fails or Vermilian restarts (interim precaution: restart after rotating). Once it is rebuilt, the new credential's fingerprint moves the context on and the old token's late answer is discarded (asserted). YouTrack resolves its credential on every read: a rewritten token moves the context before dispatch (✅ E2E, same spec). |

## One process per data directory (VERM-174, ADR-0014 §10)

| Section | Status | Where |
| --- | --- | --- |
| Second launch on the same directory exits; the first is shown and focused | ✅ E2E | `single-instance.spec.ts` |
| Symbolic link, trailing slash and `..` spellings of one directory share one instance | ✅ E2E | `single-instance.spec.ts`; identity key in `instanceLock.test.ts` |
| Separate directories run side by side | ✅ E2E | `single-instance.spec.ts` |
| A killed instance does not block the next launch | ✅ E2E | `single-instance.spec.ts` |
| Two launches at the same moment: one owner, one clean exit, one initialization, no damage, no leftover process | ✅ E2E | `single-instance.spec.ts` |
| A launch while the owner is still starting: refused; its activation queued and delivered once after initialization | ✅ E2E + 🧪 Unit | `single-instance.spec.ts`; `instanceLock.test.ts` |
| An unresponsive (stopped) owner: not terminated, not taken over; the refused launch exits 0 and changes nothing in the profile, Chromium's files included | ✅ E2E | `single-instance.spec.ts` |
| Ownership cannot be established: exit code 5, no initialization | ✅ E2E + 🧪 Unit | `single-instance.spec.ts`; `singleInstance.test.ts` |
| A launch during the owner's shutdown never initializes beside it | ✅ E2E | `single-instance.spec.ts` |
| Initialization only after ownership and ready, exactly once; ownership claimed at module load; Electron's lock not used | 🧪 Unit | `singleInstance.test.ts` |
| Identity key: no user or environment values; no path fallback; equivalent spellings | 🧪 Unit | `instanceLock.test.ts` |
| Activation channel: fixed request only, bounded time and size, absolute client deadline, coalesced early requests | 🧪 Unit | `instanceLock.test.ts` |
| macOS activation endpoint: private directory only; never deletes a file, link, directory or another user's socket | 🧪 Unit | `instanceLock.test.ts` |
| Contention, 2 and 4 contenders × 1,000 rounds, exit and SIGKILL release, separate and equivalent directories, errors, shutdown overlap | 🧪 Unit (native, CI) | `scripts/instance-lock-stress.mjs` in `instance-lock.yml` (Node) and `sqlite-packaged-check.yml` (Electron's runtime), Linux x64 and arm64, macOS, Windows |
| SQLite self-test (exempt from the lock) writes nothing into a data directory, held or not; result refused inside it | ✅ E2E + 🧪 Unit | `single-instance.spec.ts`; `sqliteSelfTest.test.ts` |
| Self-test result file: exclusive creation; existing file, hard link, dangling or other symbolic link refused unchanged; resolution errors fail closed; a swap during or after creation cannot redirect the write; descriptors always closed | ✅ E2E + 🧪 Unit | `single-instance.spec.ts` (existing file); `sqliteSelfTest.test.ts` |
| Native packaged enforcement on macOS and Windows | ✋ Manual | macOS with VERM-261; Windows at a future platform acceptance |

## State database, backups and recovery (VERM-175, ADR-0014 §2, §4–§7)

| Section | Status | Where |
| --- | --- | --- |
| Created with its application ID, installation ID, WAL and `synchronous=FULL`; first daily backup published | ✅ E2E + 🧪 Unit | `state-database.spec.ts`; `stateDb.test.ts` |
| Damaged header and failed `quick_check`: preserved in `state-damaged/<UTC>/`, original untouched, Runway edits refused (`state-unavailable`), reading continues | ✅ E2E + 🧪 Unit | `state-database.spec.ts`; `stateDb.test.ts`, `stateStore.test.ts` |
| Truncation, a damaged journal table, a failed row checksum, a foreign file: preserved once; a newer schema refused untouched | 🧪 Unit | `stateDb.test.ts` |
| Demonstrated restoration (truncation, overwritten pages, failed row checksum): preserved, fails closed, restored through the recovery path, rows, checksums and journal work again | ✅ E2E (row checksum) + 🧪 Unit (all three) | `state-database.spec.ts`; `stateStore.test.ts` |
| Migration v1 to v2 (test migration): verified pre-migration backup first; a failed backup leaves v1 unchanged and the journal refused | 🧪 Unit | `stateDb.test.ts`, `stateStore.test.ts` |
| Durable publication: fault at integrity, read-back, fsync, rename and directory sync (and copy) counts no partial backup | ✅ E2E (fsync) + 🧪 Unit (every step) | `state-database.spec.ts`; `stateBackup.test.ts` |
| A failed pre-recovery backup refuses the restore | 🧪 Unit | `stateStore.test.ts` |
| Retention boundaries per kind; newest recoverable copy of an unfinished operation protected; inventory; completed operations compacted after 90 days | 🧪 Unit | `stateBackup.test.ts`, `stateStore.test.ts` |
| Fail closed: journal-dependent operations refused; Runway edit with a damaged journal with and without an unfinished operation, an unreadable or damaged lock table, a damaged file | 🧪 Unit | `stateStore.test.ts`, `stateDb.test.ts`; the refusal's IPC code in `runwayItemIpc.test.ts` |
| Disaster recovery: explicit selection and preview, failed verification refused, non-backup file refused, destination backed up first, protected backups kept, foreign operations quarantined, unresolved credential reference reported, held worklog refuses, no change without the exact confirmation | 🧪 Unit | `stateStore.test.ts` |
| Salvage (valid rows kept, others counted rejected, locks kept) and start new (only after confirming loss; damaged file kept) | 🧪 Unit | `stateStore.test.ts` |
| Corrections (2026-12-12): newer-schema database refused by restore, salvage and start new and left untouched with its WAL; one exclusive recovery gate (concurrent confirmations, cancellation, maintenance, backups, writes, Runway edits); missing and zero-byte database after initialization; protection across a restore and a restart; incompatible backup never the protected copy; directory-sync failure and failed reopen reported, Windows limitation kept; stale confirmation; journal damage found later; missing lock; missing required check | 🧪 Unit | `stateRecovery.test.ts` |
| Retention safety (2026-12-12): failed and quarantined operations keep their oldest and newest recovery points, across a restore of an older database and a restart; several expired backups cannot all go when one holds the last recoverable copy; a newer copy, or a damaged or incompatible backup, never displaces a valid recovery point; an unreadable backup directory never authorizes a first start; journal damage found before retention removes nothing and fails closed | 🧪 Unit | `stateRetention.test.ts` |
| Boundary-backup performance on a 50 MB database (cost accepted by Kevin, 2026-12-12) | 🧪 Measured | `stateBackup.bench.test.ts` (`VERMILIAN_STATE_BENCH=1`) |
| Worklogs submitted since a backup listed from the trackers before a restore | ⬜ Gap | not implemented; the restore preview notes it (ADR-0015 D10, with VERM-259) |
| Recovery choices in Settings ▸ Health and Consistency | ⬜ Gap | the tab is VERM-177 onward; the IPC path it calls is tested |

## Operation journal (VERM-176, ADR-0014 §4–§6)

| Section | Status | Where |
| --- | --- | --- |
| Unique IDs; intent, base state, steps and locks committed, then a verified boundary backup holding them; credentials refused; lock conflicts write nothing | 🧪 Unit | `operationJournal.test.ts` |
| Pre-operation boundary backup fails: not started, locks released, nothing sent; final backup fails: outcome kept and reported; interval backup fails: operation continues | 🧪 Unit | `operationJournal.test.ts` |
| Steps committed before the call and outcomes after; 4xx rejected, lost answer uncertain; boundary backups every 25 steps and every 60 s | 🧪 Unit | `operationJournal.test.ts` |
| Start-up settles interrupted operations from their records (not started, completed, failed, applied-unverified) before the daily backup | ✅ E2E + 🧪 Unit | `state-database.spec.ts` (restoration case); `operationJournal.test.ts` |
| Restoring a backup taken while an operation is in flight turns it applied-unverified, through the recovery path | ✅ E2E + 🧪 Unit (harness) | `state-database.spec.ts` (restoration case, a boundary backup written with the app's publication code); `operationJournal.harness.test.ts` |
| Machine-readable "nothing sent" (`nothingSent`): true only for a failed operation with no step started; false for rejections, uncertain and restored operations | 🧪 Unit (+ harness) | `operationJournal.test.ts`, `operationJournal.harness.test.ts` |
| Reconciliation classifications (state-verified, unresolved with each reason), never completed or failed; unobservable kinds not asked; quarantined refused | 🧪 Unit | `operationJournal.test.ts` |
| Repeats: duplicate-risk acknowledgement for non-idempotent kinds, lock takeover, in-progress refused | 🧪 Unit | `operationJournal.test.ts` |
| Lock and unfinished-operation state: unknown (never unlocked) with a damaged journal with and without an unfinished operation, a damaged or unreadable lock table, an unreadable file | 🧪 Unit | `operationJournal.test.ts` |
| Harness (AI-151): killed at every fault point; damaged after remote submission and restored from the boundary backup; reverted by another actor (field, creation, comment, time logging) classified original-state, never failed; another installation quarantined; no repeated write in any case | 🧪 Unit (harness) | `operationJournal.harness.test.ts` |
| Snapshot import cannot reach the journal: modules independent, state database unchanged by an import, a snapshot carrying journal tables refused | 🧪 Unit | `runwaySnapshotJournal.test.ts` |
| Boundary interval measured (4.3 MB database, FLDW `/home`) | 🧪 Measured | `operationJournal.bench.test.ts` (`VERMILIAN_JOURNAL_BENCH=1`) |
| Progress shown while a boundary backup runs | ⬜ Gap | the journal emits progress events (`onProgress`); each owner's UI shows them (VERM-137, VERM-146, VERM-244) |
