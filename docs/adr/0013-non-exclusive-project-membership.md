# ADR-0013: Non-exclusive project membership

Date: 2026-12-02
Status: Proposed; superseded in part by [ADR-0015](0015-machine-local-workspaces.md)

> **Superseded in part by ADR-0015** (machine-local workspaces, 2026-12-10): non-exclusive
> membership (§1), one set of workspace- and connection-scoped operations, caches and settings
> (§2) and Focus on the ticket (§7) stand, on one computer. Membership records, "records, never
> document saves", the storage requirement and schema-2 marker, field-by-field protection, migration
> to records and the return to exclusive membership are superseded; ADR-0015 D13 states the local
> recovery rules. The text below is kept as written.

Epic: VERM-134. VERM-133 depends on it. Nothing here is implemented until this ADR is accepted.

## Context

A tracker project can be in only one folder of one workspace. Adding it to a second workspace moves
it out of the first. The user wants a project to be in several workspaces at once. That requirement
stands on its own, whatever happens to the Markdown import work (VERM-133).

What the code does today (v1.8.1, read on 2026-12-02; nothing was prototyped):

- **The per-workspace document already allows it.** `folders[].projectIds` is validated only within
  one document. No check spans workspaces, so the data needs no conversion.
- **Exclusivity is in the operations.** `setWorkspaceProjects` and the rail's
  `moveProjectToWorkspace` strip a project from every other workspace. `moveProjectToFolder`,
  `reorderProjectInFolder` and the rail's drag-and-drop act on folder or project IDs across all
  workspaces, and default folder IDs repeat between workspaces. The project context menu uses the
  first workspace that holds the project.
- **Board settings are per workspace in storage but not in the cache.** The query key is
  `['board-config', projectId]`, and saving goes to whichever workspace is active at the time. With
  a shared project, one workspace's settings could be shown in, and saved into, another.
- **YouTrack issue caches have no workspace or connection in the key**
  (`['youtrack', 'issues', shortName]`), and the issue-list request does not name a workspace.
- **Priority Desk focus is on the ticket.** `Focus`, `Focus rank` and `Why now` are YouTrack fields
  (ADR-0007), so a ticket in two workspaces has one rank, shown on both Desks. Two workspaces can
  each be valid and their shared project still give one Desk two *Now* tickets. Jira's Desk data is
  already keyed by workspace.
- **Legacy storage keeps one board configuration per project**, shared by every workspace. A remote
  change merge takes the remote `workspaces` whole and discards the local edit.
- **Concurrent edits.** YouTrack articles have no conditional write. Per-workspace saves re-read,
  merge, look again, write and read back. `projectIds` merges as one value, so two computers adding
  different projects to one folder conflict and neither choice is made for the user.

## Options considered

| Option | Pros | Cons |
| --- | --- | --- |
| **A. Keep exclusive ownership** | No change | Rejected by the user |
| **B. Membership per workspace document** | Data already fits; each workspace stays self-contained (ADR-0011); no central index | Operations, caches and menus must stop assuming one owner; older versions must be stopped from stripping |
| **C. A central membership article** | One place to query | A shared write target for every workspace; contradicts ADR-0011's one article per workspace |
| **D. Copy or alias project records per workspace** | Hides sharing from existing code | Duplicates identity, which the user ruled out |
| **E. Append-only membership records** | No overwrite of another computer's change | A new storage model with compaction. **Chosen** after the tests in section 4a |

## Decision (proposed)

### 1. Membership

- Each workspace has its own membership records (section 4b). A project may belong to any number
  of **compatible** workspaces, and at most once to each.
- **Compatible** means the same tracker kind and the same server or site. Each workspace still reads
  with its own credential reference, and a project its credential cannot read stays unreadable
  there. Membership grants no access.
- Identity is tracker, server or site, then project ID or key. Nothing in the tracker is duplicated,
  changed or deleted by a membership change.
- Adding changes only the target workspace; so does removing. **Move** remains available only as an
  explicit action naming both workspaces.
- *Unassigned* means listed by no workspace. Deleting a workspace removes only its own membership. The
  delete dialog may offer to **add** projects that would otherwise become unassigned elsewhere.
- Runway order, board settings, dismissals, status mappings and folders stay per workspace.

### 2. Operations and caches

- One set of functions adds, removes and moves projects. Every folder operation names its workspace.
- Membership changes are records, never document saves. Folder placement and order stay in the
  document: a member in no folder shows in the first folder, and a folder entry for a non-member is
  not shown. Neither changes membership.
- Every document save sends the change and the document it was made from (VERM-151).
- Board-settings reads and writes carry the workspace ID. A write for a workspace that is no longer
  active still goes to the named workspace or is refused; it never lands in another.
- Issue reads and their cache keys carry the workspace and its connection, so data read with one
  credential is never shown under another. Whether two workspaces may share a cached read is decided
  by connection identity, never by project key.

### 3. Storage modes

Shared membership **requires per-workspace storage** (decision M1, approved 2026-12-02). Legacy storage
keeps today's behavior, with an explanation and migration guidance where the feature would be. The
new project association in Markdown import is disabled under legacy (D4a); existing imports work.

### 4. Compatibility between versions

Older versions read shared membership correctly but **strip** it when the user adds, moves or deletes.
The approved gate (M3, conditional) raises the storage activation marker's schema.

**Result of testing the released v1.8.1 package on 2026-12-02 (VERM-135): the marker alone is not
enough.** It stopped every configuration write in these cases: startup, shutdown, background and
queued legacy writes, settings, workspace and project changes, and operations begun after the marker
was raised by an app already running. It did **not** stop an operation already past its marker check:
a layout save read the marker once, then wrote two articles, stripped a shared project and reported
success after the marker had been raised. v1.8.1 also writes the Jira profile article with no check at
all; per-workspace storage does not read that article. v1.2.10 and older never read the marker and
write only the old shared article.

**Decided (user, 2026-12-02): option A**, the marker with a controlled enablement. Every Vermilian is
quit first, so no operation can be in flight; old versions started later are refused; every document
is then re-read and checked. Documents stay readable and at schema 1. Option B (documents at schema 2)
was stronger only for an instance missed at that step, and left v1.8.1 unable to read any workspace.

### 4a. Concurrent writes between current versions

Version gating does not make concurrent writes safe. Tested on 2026-12-02 (VERM-135).

**The live YouTrack server (2026.2) honored no conditional article update tried.** It returned no
ETag. An invalid `If-Match`, an old `If-Unmodified-Since`, `If-None-Match: *`, an old `updated` in the
body and version-like query parameters were all ignored and the write applied. No revision field was
returned. Two concurrent body writes were both accepted. **Article comments do work as independent
records:** nine concurrent comments were all kept with distinct IDs. Their times can tie, a repeated
post makes a second comment, and comments can be edited and deleted. A comment also changes the
article's `updated`, and v1.8.1 refuses to save when that keeps moving, so records need an article of
their own.

**Packaged v1.8.1, two instances** (through the app's own save calls, against a fake server):

| Case | Result |
| --- | --- |
| Overlapping saves of one document | Both reported success; one change lost |
| **No overlap: B's layout save from a list read before A's change, sent 10 seconds later** | **B reported success and removed A's project.** A layout save takes the current remote as its base, so stale data becomes an edit |
| A board save overlapping a membership add | Membership lost. Board views, sorts, columns and dismissals are in the same document as membership |
| B saves stale board settings | A's board settings overwritten |
| Opening a board with no Kanban view | Writes by itself, with no user action |

So an editing rule alone is not enough: ordinary use writes the same document, and a stale list
removes membership even when the two computers never overlap.

| Option | Strength | Weakness |
| --- | --- | --- |
| **C1. Membership as append-only records** (comments on a separate article per workspace; each add has a unique ID and a remove names the adds it saw, so order does not matter) | A document save cannot overwrite an add or remove; a retry is harmless | Comments can be edited or deleted by hand; needs compaction, the comment permission for the user's token, backup and rollback of the records. Other settings stay best effort |
| **C2. Set merge, durable records, delayed re-checks, one computer at a time** | Less new storage | Insufficient alone, as above |

**Decided (user, 2026-12-02): C1 for membership, C2 for other shared configuration.** Ordinary
configuration saves never write membership records.

### 4b. Membership records

Built in VERM-152 (foundation) and VERM-153 (lifecycle and recovery); both are required before production
enablement.

- One record article per workspace, separate from its configuration article, holding one comment per
  operation. Each record has a format version, a unique operation ID, the project identity and the
  operation. An unknown version is refused and reported.
- **Observed remove:** a remove names the operation IDs of the adds it saw. A project is a member while
  any add for it is not named by a remove. So an add made elsewhere at the same time survives, and the
  result does not depend on comment order or time.
- A repeated operation ID counts once, so a retry is safe. A pending operation is kept on the computer
  until the record is read back, and is never silently discarded.
- **Comments are not assumed immutable.** They can be edited or deleted by anyone with permission.
  Records carry an integrity check, and each computer keeps the operation IDs it has seen, so an
  edited, missing or deleted record is reported. A check detects accidental change; it is not proof
  against someone able to rewrite it.
- **Compaction** must be shown safe when concurrent, interrupted, with offline clients and with
  operations naming old records. Otherwise automatic compaction is deferred and a controlled
  maintenance procedure is proposed.

### 4c. Protection by field

| Data | Protection |
| --- | --- |
| Project membership | Records: no document save can overwrite it. Edited or deleted comments are detected and reported, not prevented |
| Workspace definition, name, folders, connection, credential reference | Change-based save, merge, read-back, re-check, conflict report; **changed on one computer at a time** |
| Board views, sorts, columns, colors; dismissals; status mappings; Jira boards and hidden columns; master plan; prerequisites | Best effort: the same steps, no restriction. A preference may need reapplying after a reported conflict |
| Local Runway, local settings | On this computer only; not affected |
| Legacy storage | Unchanged; shared membership is not offered there |

Creating, deleting or renaming workspaces, and changing folders or connections, are done on one
computer at a time. Viewing tickets, boards, adding and removing projects, and Runways stay normal on
both. Silent loss of memberships, workspace definitions, connections, organizational data or
authorization boundaries is not accepted. Document fields still have no conditional write: re-checks
report a loss they can see, and the restriction covers what they cannot.

### 5. Migration

Follow the runbook's *Enabling shared project membership*. Under it, existing document project lists
become membership records, verified against the documents before the feature is enabled. Documents are
not rewritten. A failure before the marker is confirmed leaves the old behavior in force.

### 6. Rollback

**Return to exclusive membership** lists every project in several workspaces, and the user chooses
which workspace keeps each. It backs up documents and records first, writes the chosen membership back
to the documents as changes, confirms each, and lowers the marker last. Records are kept, not deleted.

### 7. Priority Desk

Decision M2: focus stays a fact
about the ticket, shown on every Desk whose workspace includes it, the Desk says which workspaces
share it, and a duplicate slot is shown as a conflict to resolve rather than hidden.
Per-workspace focus would replace ADR-0007's storage and needs its own ADR.

### 8. What cannot be guaranteed

No client can make an unconditional article write atomic. Read, merge, write and read-back narrow the
window and recover races between current versions, but a hand edit or a version that skips the
protocol can still overwrite a change. Conflicts that are detected are reported; this ADR claims no
transaction across articles. Membership uses option E (section 4b); a conditional-write
service would be needed to close it for documents.

## Superseded statements, once accepted

| Document | Statement | Change |
| --- | --- | --- |
| ADR-0012, Context | "Project membership is exclusive — a project lives in exactly one folder of one workspace" | Superseded |
| ADR-0012, Options, row 1 | Rejection of outcome workspaces built from project membership, so far as it rests on exclusive ownership | That reason superseded. Its other reasons (pulls in whole projects, no order) and the chosen Runway design stand |
| ADR-0012, Unchanged, Project ownership | "A project still lives in exactly one folder of one workspace" | Superseded. The rest stands: adding a ticket to a Runway changes no folders and never writes to the ticket. VERM-133 proposes an explicit project option in the Markdown import only |
| ADR-0011, section 4 | "each in exactly one folder" | Clarified: one folder **within a workspace** |
| `docs/requirements.md` | "exactly one folder in exactly one workspace" | Replaced |
| `spec/features/workspace-navigation.md` | One folder "across the entire `workspaces` array"; move and delete behavior | Replaced |
| `spec/features/workspace-runway.md` | "Project ownership … unchanged by this spec", and the synthetic example's "No project moved" note | Updated |
| `RUNBOOK.md`, workspace deletion | Projects move to a destination | Updated to add |

Everything else in ADR-0011 and ADR-0012 stays in force, including one tracker per workspace,
credential isolation, ticket membership and order on the Runway, additive repeat import, snapshots
and the ConTower boundary. `docs/customization/workspaces.md` already says one folder within a
workspace.

## Consequences

- **Easier:** a workspace can be an outcome with the boards it needs, without taking them from others.
- **Harder:** a project's tickets appear in several workspaces' All tasks, search, Desk candidates,
  stand-ups and Daily Review. Each surface needs a check for duplicates when it spans workspaces.
- **Unchanged:** the Runway database is keyed by workspace and ticket, so snapshots, backups and
  restore need regression tests, not a new schema.
- **Risk:** older versions and hand edits (sections 4 and 8); more tracker requests if caches are
  split by connection; a missed lookup that still assumes one owner.

## Decisions

- **M1 approved:** per-workspace storage required.
- **M2 approved:** Focus stays on the ticket. Conflicts are shown; changing membership never changes Focus.
- **M3 decided:** option A, the marker with controlled enablement.
- **D4a approved.** Concurrency: C1 for membership, C2 for the rest (2026-12-02).
- Production enablement needs the user's explicit approval. This ADR stays Proposed until accepted.
