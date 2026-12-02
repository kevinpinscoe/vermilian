# ADR-0013: Non-exclusive project membership

Date: 2026-12-02
Status: Proposed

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
| **B. Membership per workspace document (recommended)** | Data already fits; each workspace stays self-contained (ADR-0011); no central index | Operations, caches and menus must stop assuming one owner; older versions must be stopped from stripping |
| **C. A central membership article** | One place to query | A shared write target for every workspace; contradicts ADR-0011's one article per workspace |
| **D. Copy or alias project records per workspace** | Hides sharing from existing code | Duplicates identity, which the user ruled out |
| **E. Append-only membership records** | No overwrite of another computer's change | A new storage model with compaction; more than this needs now |

## Decision (proposed)

### 1. Membership

- A workspace document lists its own projects. A project may be listed by any number of
  **compatible** workspaces, and at most once within each.
- **Compatible** means the same tracker kind and the same server or site. Each workspace still reads
  with its own credential reference, and a project its credential cannot read stays unreadable
  there. Membership grants no access.
- Identity is tracker, server or site, then project ID or key. Nothing in the tracker is duplicated,
  changed or deleted by a membership change.
- Adding changes only the target workspace; so does removing. **Move** remains available only as an
  explicit action naming both workspaces.
- *Unassigned* means listed by no workspace. Deleting a workspace removes only its own list. The
  delete dialog may offer to **add** projects that would otherwise become unassigned elsewhere.
- Runway order, board settings, dismissals, status mappings and folders stay per workspace.

### 2. Operations and caches

- One set of functions adds, removes and moves projects. Every folder operation names its workspace.
- Project lists merge as **sets**: concurrent adds both survive. A remove against an untouched list
  is kept. A conflict in meaning (removed on one computer, moved between folders on the other) is
  reported and never guessed.
- Board-settings reads and writes carry the workspace ID. A write for a workspace that is no longer
  active still goes to the named workspace or is refused; it never lands in another.
- Issue reads and their cache keys carry the workspace and its connection, so data read with one
  credential is never shown under another. Whether two workspaces may share a cached read is decided
  by connection identity, never by project key.

### 3. Storage modes

Shared membership needs **per-workspace storage**. Legacy storage keeps today's behavior and says
why, because it cannot hold separate board settings and its remote merge can drop a membership edit.
The user decides this (decision M1).

### 4. Compatibility between versions

Older versions read shared membership correctly but **strip** it when the user adds, moves or deletes
through them. The proposal is to raise the storage activation marker's schema. From v1.8.1's code, an
older version that reads the marker then refuses every configuration write and reports it, while
reading continues. **This must be proved with a packaged v1.8.1 before anything else is built.** It
does not stop v1.2.10 and earlier, which never read the marker and write only the old shared article.

Workspace documents stay at schema 1, so reading and rollback need no conversion.

### 5. Migration

1. Install the new version on every computer. Until the next step it keeps exclusive behavior.
2. **Enable shared membership** is an explicit action. It lists what it will do, takes a verified
   local backup of every workspace document and the marker, writes nothing to workspace documents,
   then raises the marker and reads it back.
3. Existing workspaces and associations are unchanged. Each computer is checked separately.

A failure before the marker is confirmed leaves the old behavior in force.

### 6. Rollback

**Return to exclusive membership** lists every project that is in several workspaces. The user
chooses which workspace keeps each. Nothing is chosen automatically. It backs up first, removes only
the chosen associations, confirms each document, and lowers the marker last. Reinstalling an older
version without this step is safe to read with, but its writes stay refused.

### 7. Priority Desk

The user decides how a shared YouTrack ticket behaves (decision M2). Recommended: focus stays a fact
about the ticket, shown on every Desk whose workspace includes it, the Desk says which workspaces
share it, and a duplicate slot is shown as a conflict to resolve rather than hidden.
Per-workspace focus would replace ADR-0007's storage and needs its own ADR.

### 8. What cannot be guaranteed

No client can make an unconditional article write atomic. Read, merge, write and read-back narrow the
window and recover races between current versions, but a hand edit or a version that skips the
protocol can still overwrite a change. Conflicts that are detected are reported; this ADR claims no
transaction across articles. Option E, or a conditional-write service, would be the way to close it.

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

## Decisions needed

- **M1.** Shared membership only under per-workspace storage (recommended), or extend legacy storage.
- **M2.** Priority Desk: focus stays with the ticket (recommended), or a separate ADR for
  per-workspace focus.
- **M3.** Version gate by marker schema, with explicit enablement (recommended, if the packaged
  v1.8.1 test passes), or a workspace-document schema change, which would make those workspaces
  unreadable to older versions.
