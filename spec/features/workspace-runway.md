# Feature: Workspace Runway

## Description

A **Runway** is a numbered, manually ordered list of tickets that belongs to one workspace. It is
the order in which you intend to finish that workspace's work. Membership is **by ticket, not by
project**: the same ticket can sit on several workspaces' Runways, each at its own position, and
adding a ticket to a Runway never moves its tracker project, never changes any workspace's
folders, and never writes to the ticket. Every workspace has a Runway, which starts empty, for
YouTrack and Jira workspaces alike.

The Runway order is local data, kept in the existing `runway-metadata.sqlite` file in `userData`
and moved between computers with the existing manual snapshot export and import. Tracker data —
status, priority, links — is read on each refresh and never stored in the order, so a refresh can
never reorder your plan.

Around the list itself, this feature adds: a **Runway #** column and three sorts in All tasks; a
Runway # control in the ticket detail panel; link-based **blocker** display; the Runway # on
Priority Desk cards (display only); and a **Markdown import** that turns an existing written
schedule into workspaces and their initial order. The Priority Desk itself is unchanged.

Vermilian schedules; ConTower executes. No Runway, sort or import action starts an agent, sends
input to tmux or invokes ConTower, and the Runway works without ConTower.

Approved design: VERM-74. Epic: VERM-75. This spec uses synthetic keys (`READ`, `SYNC`, `PLAT`,
`OPS`), synthetic workspace names and `*.example.test` hosts only.

## Acceptance criteria

### Membership

- [ ] A Runway entry is keyed by (workspace ID, namespaced ticket ID — `yt:…` or `jira:…`). One
      ticket can be on two workspaces' Runways at different positions; removing it from one leaves
      the other unchanged.
- [ ] Adding a ticket to a Runway never calls `setWorkspaceProjects`, never changes any
      workspace's folders or project ownership, and never writes to the ticket in the tracker.
- [ ] A Runway holds tickets from its own workspace's tracker only. It may span several projects on
      that tracker. Mixed-tracker Runways are not possible.
- [ ] A workspace with **no** board projects is valid and has a working Runway.
- [ ] A Runway ticket is read with its own workspace's credential only, and no other credential
      is ever tried. Under per-workspace storage (and, from v2.0.0, machine-local storage, ADR-0015) that is the workspace's own credential reference
      (YouTrack) or Jira connection, never the Settings YouTrack token. Under legacy shared
      storage no workspace has a credential of its own, so it is the Settings YouTrack connection
      every workspace already uses. Each ticket row shows one of these states (VERM-84):
      - **Missing or not readable** — the tracker answered 404 for the ticket. YouTrack and Jira
        both answer 404 whether a ticket was deleted or this credential cannot see it, so the two
        cannot be told apart.
      - **Not readable with this workspace's credential** — an explicit access refusal (403), or a
        Jira ticket that moved to a key this workspace may not read.
      - **Missing** — only when the tracker confirms the ticket is gone (410).
      - **Wrong tracker** — the row names a ticket on the other tracker (for example after the
        workspace's backend changed). It is kept, not read, and no credential is resolved for it.
- [ ] Tickets are read in batches. A batch that fails because one ticket is unavailable (YouTrack
      answers 400 for a whole `issue id:` query if one ID does not exist; Jira does the same for
      `key in (…)`) is retried one ticket at a time on the same workspace connection, so the
      readable tickets still load.
- [ ] If authentication fails for the whole connection (401), or the workspace's credential cannot
      be resolved, the Runway shows one workspace-level error and no individual retries are made.
      A network failure, a timeout (no answer, 408 or 504), a rate limit (429), a server error
      or any other unexpected status is a refresh error, not a ticket state.
- [ ] Jira: the workspace ownership check that gates detail and link reads also admits a ticket
      that is on that workspace's Runway, on that workspace's own connection.

### Runway view

- [ ] A **Runway** entry in the left rail, between Priority Desk and All tasks, opens the active
      workspace's Runway in place of the board (VERM-85). It is there for YouTrack and Jira
      workspaces, including a workspace with no board projects.
- [ ] The view shows every saved row in its stored order: numbered tickets, section headings and
      notes, with their depth. The order comes from the local store; each ticket's details come
      from its tracker on the workspace's own connection.
- [ ] A ticket that did not resolve stays in place with its Runway #, its state and the reason
      (*Missing or not readable*, *Not readable*, *Missing*, *Wrong tracker*). If the whole read
      fails, every row stays, marked *Not refreshed*, under one warning.
- [ ] Clicking a resolved ticket opens the active workspace's existing detail panel — the
      YouTrack panel, or the Jira panel for a Jira workspace, including a Jira ticket that is only
      on the Runway. Closing the panel leaves the Runway's order and scroll position unchanged.
- [ ] On a YouTrack workspace, a read-only **Affected host** column (VERM-227) shows each ticket's
      Affected host: the value; *No affected host* when the field is there and empty; or
      *Unavailable*, with why, when the ticket or its field could not be read — never shown as
      empty. A Jira workspace's Runway has no such column. The field is found by its name and type
      once, then pinned per YouTrack server by the prototype ID the tracker reports, so a renamed
      field keeps its column and Edit host, or a later field given the same name, is never shown in
      its place. If two different fields answer to the name before anything is pinned, nothing is
      pinned and the column shows *Unavailable*. The pin is kept in `field-identity.json` in the
      user-data directory. It holds no credentials, is written atomically and only once, and fails
      closed: if it cannot be read, the column shows *Unavailable* and nothing is re-pinned (see the
      RUNBOOK). An Affected host edit in the detail panel or on the board re-reads the Runway's
      tickets; the Runway order is never written.
- [ ] On a YouTrack workspace, an **Affected host** filter (VERM-228) above the list offers a
      searchable multi-select: *All hosts*, *No affected host*, and the hosts the pinned Affected
      host field offers on the workspace's projects and the Runway's tickets' projects. The values
      are read from the projects, never a fixed list, and are matched by value ID where the tracker
      reports one, so a renamed value stays selected; a same-name field that is not the pinned one is
      never offered. The filter hides non-matching ticket rows only: headings, notes, the order and
      every Runway # stay as they are, and it shows "Showing N of M tickets" with **Reset filter**.
      A ticket whose Affected host is *Unavailable* (or not read yet) is never counted as *No
      affected host*: it is hidden while a filter is on, and the Runway says how many are hidden for
      that reason. When nothing matches, the list says so and offers **Reset filter**. Moving rows
      waits until *All hosts* is shown; removing a row does not. Each workspace remembers its own
      selection on this computer (`runwayHostFilters` in app-config.json), through a switch and a
      restart. With no pinned field the control is disabled with the reason, and a saved selection
      is shown as not applied. Filtering never changes the Runway's membership or order and never
      writes to the tracker. A Jira workspace has no filter.
      ![Affected host filter](screenshots/verm-228-runway-host-filter.png)

### Adding a ticket

- [ ] The Runway view's **Add** box takes a ticket key, a ticket link, or search text, and an
      optional **at #N**; without one the ticket goes at the end (VERM-86).
- [ ] A link must be on the workspace's own tracker host (its YouTrack server, or its Jira site),
      checked before any request. YouTrack links may be `…/issue/KEY` or the project view's
      `…/projects/PROJECT/issues/KEY`; Jira links `…/browse/KEY` or `?selectedIssue=KEY`. A link to any other host — the other tracker's included — is
      refused with a message naming the workspace's host.
- [ ] Submitting Add, or pressing Enter, reads that exact key once on the workspace's own
      connection, and on no other. This check does not widen search or detail admission: the Add
      box's search covers only the workspace's own projects and Jira boards (VERM-61, VERM-83).
- [ ] A ticket that passes is added once, through the Runway write gate, under the key the tracker
      answered with. Inside the gate, immediately before the write, a row holding the ticket under
      any ID it goes by — its readable key, or the YouTrack entity ID the check returned — refuses
      the add, and that row keeps its place and number. A 404 is refused with *Ticket missing or not readable with this workspace's
      credential.*; a timeout, no answer, a rate limit or a server error is a retryable error; a
      ticket already on the Runway is refused with no request. The order is unchanged by any
      refusal.
- [ ] Switching workspace while the check is in flight, or while the add waits for the write gate,
      cancels the add, and neither workspace's Runway changes. A switch is counted by the switch
      generation, not the active ID, so a round trip A → B → A cancels too.
- [ ] Adding never moves a project or board in any workspace.

### Runway order

- [ ] Ticket positions are numbered 1..N per workspace and stay **dense** — no gaps, no duplicates —
      after every action.
- [ ] The Runway view supports **Add**, **Remove**, **Move up**, **Move down**, **Move to #N**,
      typing a number in the row's **#** field, and drag. Each action is one transaction.
      Every row — ticket, section or note — has a drag handle, **↑**, **↓** and **Remove**;
      ticket rows also have **Move to #N** and the **#** field (VERM-87). ↑ and ↓ swap the row
      with the one immediately beside it, so crossing a heading or note keeps the Runway # and
      crossing a ticket changes it by one. A # past the end moves the ticket last; a # that is not
      a whole number of 1 or more is refused and nothing moves.
- [ ] **Remove** asks first, on the row: *Remove READ-12 from this Runway?*, or for a heading or
      note its own text, with **Remove** and **Cancel**. Confirming removes only that row from the
      active workspace's Runway; the tracker ticket and its rows on other workspaces' Runways are
      untouched.
- [ ] Remove and every Move capture the workspace-switch generation when the main process
      receives the request, and check it inside the Runway write gate after the last awaited
      validation, immediately before the write. Any switch while the edit waits — including a round
      trip A → B → A — cancels it, and neither workspace's Runway changes.
- [x] The ticket detail panel — YouTrack and Jira — has a **Runway #** control (VERM-88). Empty,
      it offers *Add at end* and *Add at #N*; filled, it shows the ticket's Runway # and offers
      *Move to #N* and *Remove*, confirmed inline (*Remove READ-12 from this Runway?*). It is
      independent of the Priority Desk: a Jira ticket with no Desk slot shows it too. The panel's
      ticket is matched to its saved row by every ID it goes by — its key, a YouTrack entity ID,
      the key a Jira panel was opened by — and by the row's tracker read, so a Jira ticket saved
      under a key it has since moved from is found; Move and Remove then use the row's stored ID.
      Adds go through the Add box's gated add (duplicate check by every ID, cancelled by any
      workspace switch); moves and removes are the Runway view's edits.
- [x] All tasks has the same **Runway #** control (VERM-90): its Runway # cell (YouTrack) or
      card badge (Jira) opens a popover holding the detail panel's control, with the same
      matching, gating, Retry and Remove confirmation. Clicks and keys in it never reach the row
      or card underneath. Opening it moves keyboard focus into it; Escape, from the number field
      or anywhere in it, closes it and returns focus to its cell or badge. Only one is open at a
      time. A cell with too little room below (a bottom row) opens it above, so its controls stay
      on screen.
- [ ] **Section** and **note** rows keep the structure of an imported schedule. They appear in the
      Runway view only, and the Runway # counts **tickets only** — a section or note never uses up
      a number.
- [ ] Every change is committed to `runway-metadata.sqlite` immediately. Order, sections and notes
      survive a restart unchanged.
- [ ] A ticket the tracker no longer returns keeps its row and position, marked **Missing or not
      readable** (or **Missing** when the tracker confirms it is gone), so a later refresh can
      restore its details. Reading the tracker never writes the Runway order.

### Storage and snapshots

- [ ] The order lives in a new `runway_item` table in `runway-metadata.sqlite`, schema version 2.
      The existing `runway_entry` (Jira Desk) and `dismissal` tables are unchanged, and the
      Jira-only ID rule stays on `runway_entry` only.
- [ ] A version 1 file is migrated to version 2 additively on first open, after a pre-migration
      copy is written. An older Vermilian refuses a version 2 file with its existing
      newer-schema error.
- [ ] **Export Runway snapshot…** writes version 2, including `runway_item`.
- [ ] Snapshot import accepts version 1 (migrated in the staging copy) and version 2, through the
      existing validation, preview, pre-import backup and single-transaction replace.
- [ ] A snapshot records the **computer that exported it** and the export time. The import
      preview shows both before anything is replaced.
- [ ] Because import replaces all local Runway data, the preview **warns when this computer has
      Runway changes newer than the snapshot's export time**, naming the latest local change,
      before the user can confirm.
- [ ] **A version 1 snapshot** predates these fields, so its preview:
  - labels the snapshot *Version 1 — will be upgraded to version 2 on import*, and says the
    upgrade happens in the staging copy, never in the live database;
  - shows the exporting computer and export time as **Not recorded (version 1 snapshot)** —
    never a guess, and never the file's modification time presented as the export time (it may
    appear only when clearly labelled as file metadata);
  - shows the warning *This snapshot does not record when it was exported, so Vermilian cannot
    tell whether this computer has newer Runway changes. Importing replaces all local Runway
    data.* in place of the newer-changes comparison, whenever this computer has any local Runway
    data;
  - shows the Runway order as empty (version 1 has no `runway_item` table), with the Desk entry
    and dismissal counts as today.
- [ ] Moving the Runway between Fedora and macOS uses manual export and import only. There is no
      automatic sync.

Storage policy: [ADR-0014](../../docs/adr/0014-local-storage-policy.md). The snapshot contract
above is unchanged by it: a snapshot is the whole **Runway** database, and never contains the
state database (`vermilian-state.sqlite`). Live database files are never shared or file-synced
between computers; finished snapshots may be copied.

### Clear Runway and Restore (VERM-224)

- [ ] **Clear Runway…** in the Runway view clears the selected workspace's Runway only. It is
      disabled while the Runway is empty or being written.
- [ ] A confirmation names the workspace and the number of tickets, sections and notes it removes.
      **Cancel** changes nothing. The confirmation offers the existing **Export Runway snapshot…**.
- [ ] Clearing first writes an automatic recovery copy with the pre-import backup mechanism (a
      whole-database backup in `runway-backups/`), and records it per workspace in
      `runway-clear-recovery.json` beside the database. Backups a record names are kept by the
      automatic backup retention. A clear of an empty Runway is refused, so it never replaces a
      recovery copy with an empty one.
- [ ] The clear is one transaction through the Runway write gate, for the active workspace only. It
      removes exactly the rows the confirmation named: if they changed since, nothing is removed.
      A workspace switch while it waits cancels it. A failed backup or write leaves the Runway and
      the previous recovery record unchanged and says so.
- [ ] Only that workspace's `runway_item` rows change. Other workspaces' Runways, the Jira Desk
      (`runway_entry`), dismissals, Focus, stand-up data and workspace project membership are
      unchanged, and nothing is written to the tracker.
- [ ] After a clear, the Runway view offers **Restore cleared Runway**, naming when it was cleared and
      what it held. Restore reads only that workspace's rows from the recovery backup and writes
      them back exactly (IDs, order, depth, text, timestamps) in one transaction, into an empty
      Runway only. It never takes other workspaces back to the backup. A missing or unreadable
      recovery copy is refused, writing nothing.
- [ ] Persistence: a cleared Runway stays cleared after a restart, with Restore still offered; a
      restored one stays restored, and the offer is gone.

### All tasks

- [x] All tasks shows the workspace's project issues **plus** tickets added individually to the
      Runway from outside those projects, de-duplicated by namespaced ID (VERM-89): a ticket in a
      project and on the Runway appears once, and so do two Runway rows that read as the same
      ticket. YouTrack and Jira (projects and boards) alike, read on the workspace's own
      connection. An inline edit to an outside Runway ticket shows in its row.
- [x] Runway tickets make All tasks available in a workspace with **zero** board projects: it
      shows every readable ticket on its Runway, each exactly once (VERM-89). *Select a project*
      is shown only for a workspace with neither projects nor Runway tickets; a Jira workspace
      with no projects or boards says so above its Runway tickets.
- [x] **The filter decides which tickets are visible**, wherever a ticket came from (VERM-89). A
      resolved ticket from the Runway follows **Show closed** / **Show done** exactly as one from a
      project does. When that hides every ticket, All tasks stays open and says *All tickets are
      hidden by the current filter*, with the Show closed or Show done control.
- [x] A Runway ticket the tracker cannot read (*Missing*, *Not readable*, or a failed lookup) is
      not listed in All tasks; the Runway view keeps its position and explains its state. A
      failed Runway lookup still shows the tickets loaded from the workspace's projects or boards
      (VERM-89). When All tasks is empty because its Runway tickets cannot be read, it says so and
      offers **Open Runway**, which opens the Runway view; when closed tickets are hidden too, it
      gives both reasons and offers both Open Runway and the toggle.
- [x] All tasks lists only tickets still saved on the Runway: a removed ticket leaves at once,
      even while the tracker's answers are cached; one that is also in a project or board stays,
      once, through that source (VERM-89).
- [ ] In the zero-project All tasks, each ticket shows its Runway # and all three sorts work
      (VERM-90, VERM-91, VERM-92).
- [x] Both All tasks views (YouTrack and Jira) have a **Runway #** column (VERM-90). YouTrack's
      table has a *Runway #* column; Jira's All tasks is a card board, so each card carries a
      Runway # badge beside its key. Each shows the ticket's Runway # on the active workspace's
      Runway, blank when it has none and *?* when its position cannot be verified.
- [x] A sort control offers three keys, each ascending or descending (VERM-92 for YouTrack's All
      tasks table; Jira's All tasks board is VERM-93):

  | Sort key | Order |
  | --- | --- |
  | **Runway #** | By Runway position. Tickets with no position come **last in both directions**, among themselves by ticket ID ascending. |
  | **Tracker priority** | The tracker's own order — YouTrack's `Priority` bundle order; each Jira project's priority order from editmeta — never alphabetical. Applies to the **whole list**, positioned and unpositioned alike. **Ascending is the order the tracker lists, most urgent first.** Each ticket ranks by its position in **its own project's** order, so tickets from different Jira schemes compare by rank (`Highest` and `P1` are both rank 1). Only **known** ranks follow the direction. A priority whose rank is unknown — a value its project's order does not list, or a project whose order is unknown — comes **after every ranked ticket in both directions**, followed by tickets with no priority, last in both directions. |
  | **Ticket ID** | The displayed key's **project prefix as text** (code unit by code unit, no locale), then its **final number numerically**: ascending gives `VERM-90` → `VERM-101` and `OPS-96` → `OPS-956` → `OPS-4089`; descending reverses each. Applies to the **whole list**. |

- [x] Ties under **Runway #** and **Tracker priority** break by the ascending **Ticket ID** order
      (prefix as text, number numerically), even when those sorts are descending, so the order is
      fully deterministic.
- [x] **Sorting never writes Runway positions or tracker fields.** Switching sorts calls no
      Runway write and no tracker write, and Runway positions are identical afterwards.
- [x] The chosen sort is remembered **per workspace, on this computer only**. It is saved as a
      local view setting, not in the snapshot and not in the tracker, so it survives a restart.
      Saving it is the only write a sort change makes. It lives in `app-config.json`'s
      `allTasksSorts`, by workspace ID (VERM-92).
- [x] YouTrack's Tracker priority order is each project's own configured `Priority` bundle, read
      by `ordinal` on the workspace's own connection for every project the visible tickets come
      from — tickets added to the Runway from outside the workspace's projects included. A project
      whose bundle cannot be read ranks its tickets as unknown (VERM-92).
- [x] In YouTrack's All tasks a chosen sort lists every visible ticket as **one flat list**, with no
      status sections, so the Runway # reads straight down across statuses; the Status column
      stays and the filters still apply. **Clear sort** returns to the usual status sections and
      removes only the active workspace's remembered entry (VERM-92).
- [x] One sort is active at a time. Clicking the **Runway #** or **Priority** column header chooses
      that sort (a second click reverses it) and is remembered like the control. The other
      headers (Task, Status, Category, Due date) are a temporary sort inside the status sections
      for this session; they leave the remembered sort untouched (VERM-92).
- [ ] Project boards keep their own sorts and drag order; the new sorts apply to All tasks only.
- [x] *Optional:* the same sort control orders cards **within** each Kanban status column, for
      YouTrack and Jira. The column order itself is unchanged. With no sort chosen, Jira columns
      keep today's order. The Initial Usable Milestone does not depend on this (VERM-93):
      - **Jira's All tasks board** uses the All tasks sort (`allTasksSorts`) — it is All tasks.
        Tracker priority ranks each card by its own project's scheme, a Runway ticket from
        outside the workspace's projects included (read only for the workspace's own projects and
        its Runway tickets' projects).
      - **YouTrack project boards' Kanban view** has its own sort, remembered per workspace on
        this computer in `app-config.json`'s `kanbanSorts`, apart from All tasks'. It replaces
        the table's Sort menu in Kanban, which never ordered Kanban cards. Tracker priority uses
        the project's configured Priority bundle. With no sort, the cards keep today's order.
      - Each YouTrack Kanban card carries the All tasks **Runway #** cell and its popover. A press
        on the cell or its popover never starts a card drag.

### Blockers

- [x] Each Runway ticket shows one state, in the Runway view and as a badge in All tasks (VERM-98):

  | State | Rule | Shown with |
  | --- | --- | --- |
  | **Done** | The ticket is resolved | kept in place |
  | **Blocked** | A prerequisite is known to be open, or the ticket's own status is blocked (YouTrack `BLOCKED`, or a Jira status mapped to blocked), even when every linked prerequisite is resolved | each open blocking key, its status, and its Runway # here or *external*; any prerequisite whose state is unknown |
  | **Ready** | Unresolved, links read, every prerequisite known and resolved | — |
  | **Unknown** | Nothing open is known, but the links could not be read (offline, not readable with this credential, stale) or a prerequisite's state was not reported | the reason |

  Precedence: Done, then Blocked, then Unknown, then Ready. A known open blocker wins over an
  unknown one (Kevin, VERM-97).

- [x] Links are read into a provider-neutral `IssueLink` on each ticket: link type, direction as
      that ticket sees it, the wording from its side (the link type's name when that direction has
      no wording — never the other direction's), and the linked ticket's key, summary and resolved
      state: resolved, open, or *unknown* when the tracker did not say — never assumed open
      (YouTrack: VERM-94; Jira: VERM-95). A ticket whose links were not read has
      none recorded, which the blocker states treat as *Unknown*, never as "no prerequisites".
      Whether a link is a prerequisite is decided from its type and direction at display time
      (`linkRole`): an inward link of a prerequisite type (YouTrack `Depend` "depends on", Jira
      `Blocks` "is blocked by") makes the linked ticket a prerequisite.
- [x] A linked Jira ticket counts as done when its own project's status mapping says so, if the
      workspace maps that project's statuses; otherwise when Jira's status category is Done. A
      linked ticket with no readable status is *unknown*. A Jira link type whose two wordings are
      the same (`Relates`) is undirected (VERM-95).
- [x] The blocker state engine (`shared/blockerState.ts`, VERM-97) computes these states, the
      open and unknown prerequisites, and order conflicts, as a pure function of the ticket, its
      links, the workspace's prerequisite link types and the Runway order. It never writes and
      never reorders. A prerequisite's state is its link's resolved state, else its own Runway
      row's; its status name, for display only, is its Runway row's, else the one carried with
      the link (both adapters read it from the request they already make), else none.
- [x] In the Runway view each read ticket shows its state, its open blockers and any order
      conflict. In All tasks a badge sits beside Runway #, in the list and on Kanban and Jira
      cards, only for Blocked or Unknown; the full reason shows on hover and on keyboard focus,
      and the badge never opens the row (Kevin, VERM-98).
- [x] **Refresh** in the Runway view re-reads its tickets past the one-minute cache. A
      successful status edit, in the detail panel or All tasks, re-reads the workspace's Runway
      tickets, so a dependent's state follows its prerequisite. A refresh never writes the order.
- [x] A ticket blocked only by its own status shows the reason *Blocked by status, no linked
      prerequisite* (decision E), or *Blocked by status. All linked prerequisites are resolved.*
      when it has resolved prerequisite links (Kevin's clarification of decision E, VERM-97).
- [x] Prerequisite link types are configurable per workspace. Defaults: YouTrack `Depend`
      (*depends on* is a prerequisite) and Jira `Blocks` (*is blocked by* is a prerequisite).
      `Subtask` and parent links are never blockers. Chosen in Manage workspaces →
      **Prerequisites…** from the workspace's own tracker's link types: for each, the wording
      that answers "What am I waiting on?", so a custom type worded the other way works.
      `Subtask` and undirected types are shown but can't be chosen. Saved in the workspace's own
      article (per-workspace storage; from v2.0.0 the machine-local workspace document, ADR-0015) as `prerequisiteLinkTypes`; absent is the default, an
      empty list means no link is a prerequisite, and **Reset to default** removes it. When the
      tracker can't be read, the saved choice is shown and can't be edited; closing keeps it,
      and **Reset to default** still removes it through the normal workspace save (VERM-96).
      Saves combined from the same starting document keep every field, the Master plan included.
- [x] A blocker outside the Runway shows as *external*, e.g. *Blocked by PLAT-40 (external,
      In Progress)*, or *Blocked by PLAT-40 (external)* when no status name is known, with an
      explicit **Add to Runway** action, which inserts it immediately above its dependent; every
      existing row keeps its relative order (VERM-98). The action names the dependent by its
      stored ID, and its position is read inside the store transaction: a dependent that moved
      still gets the blocker immediately above it, and one that was removed leaves the Runway
      untouched. A switch of the active workspace while the add waits (A → B → A included)
      cancels it, and a ticket already on the Runway under its readable key or its tracker ID is
      refused inside the write gate.
- [x] A prerequisite positioned after its dependent shows an **Order conflict** badge, e.g.
      *Order conflict — SYNC-3 is #5, after this (#2)*, with an explicit
      **Move prerequisite above** action. Nothing moves until it is clicked. Raised only when
      both tickets are known to be open on this Runway; when either one's state is unknown, that
      uncertainty is shown instead (VERM-97). A Jira ticket with no resolution and no usable
      status role is unknown, never open, and a saved Runway row is found by entity ID or key even
      when its tracker read failed. **Move prerequisite above** moves the prerequisite immediately
      above its dependent in one transaction; every other row keeps its relative order (VERM-98).
      It too names the dependent by its stored ID, finds it inside the transaction, leaves the
      Runway untouched when the dependent was removed, and is cancelled by a workspace switch.
- [x] Blocker state is computed on each refresh and held only in the renderer cache. A refresh
      never writes the Runway order.

### Priority Desk (display only)

- [x] Priority Desk behavior and storage are unchanged for both trackers: YouTrack's `Focus`,
      `Focus rank` and `Why now` fields; Jira's `runway_entry`; Choose next, *Not this week*, the
      AI adviser and Daily Review. Desk picks are not restricted to the Runway.
- [x] A Desk card shows the ticket's Runway # in the active workspace, when it has one: the Now,
      Next and Then cards for both trackers, and YouTrack's Choose next candidates (VERM-99). It is
      read-only, blank when the ticket is not on this Runway, and `?` when its position cannot be
      verified; the candidate order is unchanged.
- [x] Runway rows and All tasks rows show the ticket's Desk slot (Now, Next or Then), when it has
      one, as a read-only chip beside the Runway # (VERM-99). For YouTrack the slot shows only when
      the ticket is on the active workspace's Desk — in its projects, open, Focus rank 1–3 — so a
      ticket ranked on another workspace's Desk shows none; a rank two tickets share shows on both,
      marked shared. For Jira it is the workspace's own Desk entry. A Runway row's stored tracker
      is checked first, so a row stored for the other tracker shows none even when its key
      matches; it is then matched by its stored ID and by the IDs the tracker returned, so a moved
      Jira ticket keeps its slot under either key. Jira's All tasks has cards only, and they are
      unchanged: their star and rank control already shows the rank.
- [x] Promoting or demoting a ticket on the Desk never changes a Runway position.

### Markdown import

- [x] Import shows a **preview**; nothing is written until **Apply**, and **Cancel** leaves
      `runway-metadata.sqlite` byte-identical (VERM-102).
- [x] Each `##` heading becomes a **proposed workspace** — new, or mapped to an existing workspace
      by name. `###` and deeper headings become **section** rows inside it (VERM-100, VERM-102).
- [x] In the preview the grouping can be corrected: rename, merge, split a `###` into its own
      workspace, map to an existing workspace, choose the workspace's tracker connection, or skip (VERM-103).
- [x] A ticket is **scheduled** when it leads a list item — `- [ ] KEY …`, `- [ ] <ticket URL> …`,
      `- [-] …`, `- [X] …`, or a plain bullet starting with a key or URL. Scheduled tickets become
      #1..N in file order, and `[X]` items keep their place (VERM-100).
- [x] Keys in prose, nested sub-bullets, tables or code fences, or after "see", "moved to" or
      "replaced by", are listed under **References**, unticked. Ticking one schedules it (VERM-100, VERM-103).
- [x] Prose paragraphs, non-ticket checklist items and fenced blocks become **note** rows at their
      position (VERM-100).
- [ ] **Two additions for the Markdown export** (VERM-278, Kevin's authorized minimal amendment,
      2026-12-17). `#######` (seven `#`) is a **section at depth 4**; eight or more stay a
      paragraph. A top-level fenced block whose info string is `vermilian-note`, optionally
      followed by `depth=N` (0 to 4), is **one note row** at that depth holding exactly the lines
      between its fences — no dedent, no trimming — and nothing in it is scheduled or becomes a
      heading or list; keys in it are code References. Any other info string, a depth outside
      0–4, or such a block inside a list item is ordinary code. Every other file imports exactly
      as before.
- [x] **Repeated headings and notes are preserved.** A heading or note whose text appears more
      than once in the file — two `### Later` sections, or the same note under two headings —
      becomes one row per occurrence, each at its original location. Matching text is never
      merged or dropped (VERM-100, VERM-104).
- [x] A key on the other tracker, or one the workspace's credential cannot read, is listed as
      unmatched and becomes a note (VERM-101, VERM-104).
- [x] Importing a ticket never adds its project to the workspace (VERM-104), unless the
      **Add referenced projects to workspace** option below is selected (VERM-133).
- [x] **Repeat import is additive and append-only:** into a non-empty Runway, tickets new to it
      are offered **at the end**, in file order. Every existing ticket keeps its Runway #;
      nothing is inserted between existing rows, removed or reordered. Tickets missing from the
      file are only listed (VERM-105).
- [x] A repeat import never duplicates structure. A section or note in the file matches an
      existing row by **kind, text and occurrence** — the first `### Later` in the file matches
      the first `### Later` row, the second matches the second — and a matched row stays where
      it is. Only occurrences the Runway does not already have are new; they are appended at the
      end with the new tickets, in file order. Importing the same file twice leaves the Runway
      unchanged (VERM-105).
- [x] **Apply** is one transaction, taken after a pre-apply snapshot in `runway-backups` (VERM-104).
- [ ] **Replace existing Runway** (VERM-225). A group mapped to an existing workspace offers **Add
      to existing Runway** (the append-only import above, unchanged, and the default) or **Replace
      existing Runway**. A new workspace has no Runway to replace, so it has no choice. Existing
      Markdown files import the same way in both modes.
- [ ] Replace validates the whole file under the same contract as Add before anything changes:
      duplicates, invalid keys, unreadable or missing tickets, other-tracker keys, References and
      notes are handled exactly as above. Its preview lists the tickets **retained**, **added**,
      **removed** and **reordered** (the fewest retained tickets whose relative order changes),
      the sections and notes the Runway ends with and those it removes, and marks each row
      **Kept** or **Added**. It offers **Export Runway snapshot…**.
- [ ] Replace makes the Runway exactly the file's rows, in file order: its ticket membership and
      order, and its sections and notes. A ticket matches as in Add (any of its IDs, either side);
      a section or note by kind, text and occurrence. A retained row is the same stored row, keeping
      its ID and the date it was added; a retained section or note takes the file's depth. No
      manual clear is needed. A Runway that already has exactly these rows has **Nothing to
      change**. While a saved ticket cannot be read it is **Unable to verify** and Replace is
      refused, since it might be a ticket in the file under another key.
- [ ] Apply re-plans under the Runway write gate and refuses, writing nothing, if the Runway or
      the plan changed since the preview. It then writes the pre-apply backup and, before any row
      changes, records it as that workspace's recovery copy (Clear Runway's mechanism, cause
      `replace`). The replacement is written in Apply's single transaction; if it fails, the Runway
      and the previous recovery record are unchanged and the dialog says so. Cancel and invalid
      input change nothing.
- [ ] After a replace the Runway view offers **Restore earlier Runway…**: after a confirmation, and
      only if the Runway still has exactly the rows shown, it backs up the Runway as it is and puts
      the earlier one back exactly, in one transaction. **Keep this Runway** dismisses the offer
      (a Clear Runway's offer cannot be dismissed). A later Clear Runway or replace takes the
      record's place.
- [ ] Replace never changes tracker issues, workspace project membership, other workspaces'
      Runways, the Jira Desk, Focus, dismissals, stand-up data or unrelated configuration.

#### Project association (VERM-133)

Amended by VERM-144 (Kevin, 2026-12-02, VERM-133 decisions D1–D5 with D4a; restructured
2026-12-10 under ADR-0015 D13; VERM-280, 2026-12-17).

- [ ] The preview offers **Add referenced projects to workspace** for each group. It lists every
      project its verified tickets belong to, with the project's name, its identifier (YouTrack
      short name, Jira key), how many of the group's tickets are in it, and whether it is already
      in the destination workspace. Each project can be selected or deselected on its own, and
      the summary counts the projects to add.
- [ ] Projects come from the **tracker metadata of verified tickets**, read on the group's own
      connection by the same matcher as the tickets (VERM-101) — never from a key's prefix alone.
      A ticket whose key moved (`READ-101` now `READ-12`) counts for the project it is in now. A
      project that cannot be verified — its ticket is unmatched, unreadable or on the other
      tracker, or its project metadata cannot be read — is listed with a warning and cannot be
      selected.
- [ ] Defaults: a **new** workspace has the option on, with every verified project selected; an
      **existing** workspace has it off.
- [ ] Association only ever **adds**. It never removes an association, never adds a project the
      workspace already has (no duplicate), and never moves a project out of another workspace:
      membership is non-exclusive (VERM-134, ADR-0013), so a project shared with another workspace
      stays there unchanged. Associating a project puts none of its other tickets on the Runway;
      they show in All tasks through the project, as any project's do.
- [ ] Runway order, the append-only Add, Replace and duplicate prevention are unchanged by the
      option. A **projects-only** repeat import — a file whose tickets are already on the Runway —
      may still add projects; with nothing to add to the Runway and no project selected it is
      *Nothing new to add*.
- [ ] Clear Runway, Replace and Add never remove an existing association, with or without the
      option, and a ticket left out of a Runway stays in All tasks while its project belongs to
      the workspace (VERM-280; `runway-membership.spec.ts`).
- [ ] **Where it is available (D4a, ADR-0015 D13).** Project association is a coordinated local
      operation, so it is offered only on a computer whose workspaces are **machine-local**
      (migrated). Under per-workspace or legacy shared storage the option is shown disabled, with
      the reason, and the import is exactly as it was: tickets only, no projects.
- [ ] **Recovery.** An Apply with projects is one coordinated operation (`local.import-association`)
      in the operation journal: a unique operation ID, its intent with before- and after-images
      of each workspace's membership and of the Runway rows, recorded durably before anything
      changes, and the affected workspaces locked until it is final. Each store's step leaves its
      own evidence. The journal keeps the operation until every write is confirmed.
- [ ] An interrupted Apply is found at the next start and before another Apply. Vermilian shows
      what it reached and offers only the actions whose evidence verifies — **Complete**,
      **Discard**, or **Leave unresolved** — and Kevin chooses; nothing is replayed automatically.
      Discard removes only the memberships this operation added and only while they are unchanged
      since; a project that was already there, or that another change has touched, is never
      removed and is reported as a conflict. Running a recovery action twice changes nothing more.
- [ ] The import never reports an unconfirmed Apply as complete. No atomicity across stores, and
      no protection against every concurrent change, is claimed: the guarantee is old state, new
      state, or a reported recoverable state.
- [ ] Nothing is written to the tracker by the option, its Apply or its recovery.

### Markdown export (VERM-269: VERM-278 engine, VERM-279 action)

- [ ] **Export Markdown…** sits beside **Import from Markdown…** and writes the selected
      workspace's complete Runway — every section, ticket and note in Runway order, whatever filter
      is active — as a UTF-8 Markdown `.md` file that the Markdown import above reads back as the
      same rows (kind, order, depth, text and ticket identity). Not JSON, a database snapshot or a
      workspace backup.
- [ ] The file: `## <workspace name>`; sections `###`–`######` for depth 0–3 and `#######` for
      depth 4; tickets as `- [ ] <ticket URL>` on the workspace's tracker (`[x]` only when resolved
      state is known locally), with a summary only when it is already known locally, its keys and
      links escaped so they add no References; notes as written when they read back as the same
      note, otherwise as a `vermilian-note` block (above). An empty Runway is the heading alone and
      imports as an empty Runway, with no note.
- [ ] Only stored identities. A ticket stored by its YouTrack internal ID is written
      `- [ ] [2-45](<server>/issue/2-45 "vermilian-id")` and imports as that ticket under that ID;
      the link title is what marks it, so a link to an internal ID without it is ordinary text, as
      before. A ticket whose link cannot be built from stored data is written by its key (no tracker
      URL known) or by its stored ID (an internal ID with no tracker URL known, since every server
      has its own `2-45`; a ticket from the other tracker; an ID that is not a ticket ID), never
      with an invented link, and the result names it. The Runway stores Jira tickets by key only
      and refuses a numeric Jira ID.
- [ ] Notes keep their text exactly, leading tabs and spaces included. Carriage returns are the
      exception: they are written as line feeds, and the result names the note.
- [ ] Under per-workspace storage, when the configuration articles cannot be read (or do not
      answer in 10 seconds), the export uses the workspace as last read this session (name, tracker
      and links, kept in memory only). After a start with no reading it uses what this computer
      keeps: the workspace last shown, its Runway rows, and its name if the local layout has it;
      tickets are then written as keys without links, and the result says so. **Runway** stays in
      the rail for this. With no workspace recorded on this computer the export is refused and says
      why. Nothing new is stored.
- [ ] Not represented, and named in the result and the documentation (D1 option (a)): tracker
      priority, tracker dependencies and project associations. Anything else that would not import
      back exactly is named in the result; nothing is lost silently.
- [ ] Read-only and offline: the rows are read from `runway_item` under the application write gate
      (VERM-247), refused while the workspace is locked by an unfinished coordinated operation or
      when that cannot be established; nothing is written to Vermilian state, and no tracker
      request is made.
- [ ] Only the rows, the workspace name and the tracker's public base URL go into the file. No
      credential, fingerprint, credential source, OpenBao location or file path; a result that
      looks like it holds a secret is withheld (`exportViolations`).
- [ ] A native Save As suggests `<workspace>-runway-YYYYMMDD-HHMMSS.md` (local time,
      filesystem-safe) and confirms a replacement of the final file name, also when `.md` is
      added to the name typed. The file is written to a temporary file and
      renamed, so a failed write leaves any existing file unchanged and the reason is shown.
      Cancel writes nothing and is not an error. Success shows the path and the counts of tickets,
      sections and notes.

### ConTower boundary

- [x] Adding, removing, moving, sorting or importing tickets never starts an agent (such as
      Claude Code), never sends input to tmux, and never invokes ConTower. A test asserts this for
      the Runway, sort and import handlers (VERM-106).
- [x] This is not a ban on every child process: a workspace whose tracker credential comes from
      a shell command still runs that command, and credential reads keep working during Runway,
      sort and import actions (VERM-106).
- [x] The Runway is fully usable with ConTower absent (VERM-106).

### End-to-end acceptance

Fixtures: synthetic YouTrack projects `READ`, `SYNC` and `PLAT` in the fake YouTrack, with
`Depend` links; their Jira equivalents in the fake Jira, with `Blocks` links and the keys
`OPS-956` and `OPS-4089`.

- [x] **1. Import:** the Markdown example below produces a workspace with tickets #1..5 in file
      order, the section and notes in place, READ-9 unscheduled and no project moved. Cancel
      leaves the database byte-identical (VERM-102, VERM-104).
- [x] **2. Repeat import:** after moving READ-20 to #1 and adding a key to the file, a second
      import keeps every existing position (READ-20 stays #1), offers the new key at the end,
      and removes nothing (VERM-105).
- [ ] **3. Reorder:** positions stay dense 1..N after any action — up, down, *Move to #N*, typed
      #, drag, remove, re-add — from the Runway view, All tasks or the detail panel (plus a unit
      test over random action sequences).
- [ ] **4. Membership:** READ-14 sits in two workspaces at #3 and #1, each keeps its own
      position, and project ownership is unchanged.
- [ ] **5. Sorts:** the Runway # sort puts unnumbered tickets last both ways; the priority sort
      follows tracker order across the whole list; the ID sort is numeric, `OPS-956` → `OPS-4089`
      ascending and the reverse descending, across the whole list.
- [ ] **6. Sort safety:** switching sorts writes no Runway position and no tracker field, and
      the positions afterwards are identical. Only the remembered sort is saved locally.
- [x] **7. Kanban (optional):** each status column follows the chosen sort, and the column order
      is unchanged.
- [ ] **8. Blockers:** resolving SYNC-3 turns READ-14 from Blocked to Ready without reordering,
      and PLAT-40 still shows as external on SYNC-7.
- [ ] **9. Order conflict:** moving SYNC-3 below READ-14 flags the conflict, and nothing moves
      without a click.
- [ ] **10. Desk unchanged:** the existing Desk e2e specs pass unmodified, and promoting a ticket
      never changes its position.
- [ ] **11. Credentials:** a ticket the workspace's credential is refused shows as
      *Not readable*, one it gets a 404 for shows as *Missing or not readable*, and no other
      credential is used.
- [ ] **12. Restart:** the order, sections, notes and remembered sort are identical after quit
      and relaunch.
- [ ] **13. Snapshot restore:** an exported snapshot restores the order exactly, a version 1
      snapshot is accepted, and a backup is written first.
- [x] **14. ConTower:** Runway, sort and import actions start no agent, send nothing to tmux
      and never invoke ConTower, while a workspace with a shell-command credential still reads
      its tickets (VERM-106).
- [ ] **15. Zero-project All tasks:** in a workspace with no board projects and five Runway
      tickets, All tasks lists each of the five exactly once and sorts them correctly by
      Runway #, tracker priority and ticket ID, each ascending and descending.
- [x] **16. Repeat import of an unchanged file:** importing the example below a second time
      adds no ticket, section or note and changes no Runway # (VERM-105).
- [ ] **17. Transfer warning:** importing a snapshot older than this computer's latest Runway
      change shows the exporting computer and the newer-local-changes warning before the user
      confirms. A version 1 snapshot shows *Version 1 — will be upgraded*, the exporting computer
      and export time as *Not recorded (version 1 snapshot)*, and the cannot-tell warning.
- [x] **18. Repeated headings and notes:** a file with two `### Later` sections, each holding the
      same note, imports as two section rows and two note rows at their original locations;
      importing it a second time adds nothing (VERM-104, VERM-105).

### Example (synthetic)

A Markdown schedule section. The YouTrack server is `yt.example.test`:

```markdown
## Ship the offline reader

Readers lose their place on the train. Target: before the spring release.

- [ ] https://yt.example.test/issue/READ-12 - Cache articles locally
- [ ] SYNC-3 - Conflict-free merge library
- [ ] READ-14 - Sync read state between devices
- [ ] SYNC-7 - Background sync worker
- [ ] READ-20 - Offline indicator in the toolbar

### Later

- Look at READ-9 again; it was the first attempt and is mostly obsolete.
```

After import, the Runway view of workspace *Ship the offline reader* (a YouTrack workspace with
no board projects), with Desk slots set afterwards using today's Desk controls:

| Runway # | Row | Blockers | Desk |
| --- | --- | --- | --- |
| — | *note:* "Readers lose their place on the train. …" | | |
| 1 | READ-12 Cache articles locally | Ready | Now |
| 2 | SYNC-3 Conflict-free merge library | Ready | Next |
| 3 | READ-14 Sync read state between devices | Blocked by SYNC-3 (#2 here) | |
| 4 | SYNC-7 Background sync worker | Blocked by PLAT-40 (external, In Progress) | |
| 5 | READ-20 Offline indicator in the toolbar | Ready | Then |
| — | *section:* Later | | |
| — | *note:* "Look at READ-9 again; …" | | |

- READ-9 is an unticked reference, so it is a note, not a ticket.
- No project moved: `READ` and `SYNC` stay in whichever workspace owns them.
- All tasks sorted by **Ticket ID ascending:** `READ-12, READ-14, READ-20, SYNC-3, SYNC-7`.
- All tasks sorted by **Runway # descending:** `READ-20 (5), SYNC-7 (4), READ-14 (3), SYNC-3 (2),
  READ-12 (1)`, then any unnumbered tickets by ticket ID ascending.
- When SYNC-3 is resolved, the next refresh shows SYNC-3 as Done, still at #2, and READ-14 as
  Ready. The order does not change.

### Out of scope

Any Priority Desk change; project-ownership or Add-projects changes (the import's own project
association above is the one exception); automatic cross-machine
sync; writing to Jira; creating or editing tracker links; mixed-tracker Runways; Markdown export;
ConTower implementation; starting an agent from any Runway, sort or import action (the separate,
explicit Work in ConTower button is specified in `work-in-contower.md`); new sorts on project boards.

## Wireframe

None yet. The synthetic example above stands in for the Runway view's layout.

## Open questions

- [ ] Jira link-type names on real sites have not been checked live; the per-workspace
      prerequisite link setting covers a site whose names differ from the `Blocks` default.
- [ ] Not yet verified that every screen copes with a workspace that has no board projects; the
      Runway view is the first screen built for one.
- [ ] `docs/requirements.md` does not yet describe this feature, and three of its statements
      need updating once it ships. *Scope* calls YouTrack the source of truth reached only
      through its REST API, but the Runway order is local data, and Jira workspaces exist.
      *Workspaces and organization* says workspace data syncs through `_vermilian-config`, but
      the Runway moves by manual snapshot only. *Priority Desk* says desk preferences use "no
      new local task database", which stays true for the Desk, but the Runway adds a local
      table. Project ownership ("exactly one folder in exactly one workspace") and the Desk's
      own blocker warning are unchanged by this spec.
