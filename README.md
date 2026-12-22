# vermilian

> **V**alidate **E**stimates, **R**equirements, and **M**ilestones; **I**dentify, **L**og **I**ssues, **A**ssign **N**ext steps.

An Electron desktop application that provides an enhanced frontend for a self-hosted [JetBrains YouTrack](https://www.jetbrains.com/youtrack/) instance.

Vermilian features a high-density work queue for triaging and managing YouTrack tasks across table and Kanban views.

I decided not to design yet another project-management backend because YouTrack already manages the projects and workflows I need.

So I created Vermilian as a better frontend alternative with a dense work queue, table view, task popouts, and a Pomodoro timer.

Vermilian also features a fully functional Kanban board for quick task review.

## To do

- Coming in 2026 Q3-Q4 Prioity tasking with AI assist. Mock up at  <https://kevinpinscoe.github.io/vermilian/>

## Status

**Next major version: v2.0.0 (in development).** Workspaces become machine-local and move between
computers only by explicit export and import; each computer migrates once, under a preview
([ADR-0015](docs/adr/0015-machine-local-workspaces.md)). Personal previews are numbered
`2.0.0-preview.N`. Until then the v1.x behaviour below applies.

**v1.9.0 — current release.** Vermilian is feature-complete against its specification and
available from [GitHub Releases](https://github.com/kevinpinscoe/vermilian/releases) and package
managers (see [Installation](#installation)). See the [changelog](CHANGELOG.md) for what changed in
each release.

- **Built and working:** the monday.com-style task board (table + Kanban) with grouping, filtering,
  and sorting; an **Assignee** filter on every board (Me, Unassigned, and each assignee), with a per-workspace
  **Default assignee** that opens All tasks on that person's issues; a search
  box above the All tasks and Jira boards that filters the loaded cards by key or summary and
  searches the backend for issues not on the board (press **/** to focus it); a top-bar issue
  search scoped to the active project (or the whole workspace when no project is selected) that
  follows the workspace's backend, so a Jira workspace searches its own Jira projects; the task detail panel with inline field editing; the full Pomodoro focus
  timer (state machine, focus-mode lock, quit protection, crash-recovery checkpointing, and an
  automatic YouTrack worklog on stop); a **Save and quit / Quit without saving / Cancel**
  confirmation when you quit with unsaved edits (on macOS, closing the window asks separately); the AI and daily stand-up flows; layered credential storage
  (shell command, file, OS keychain, or OpenBao) that never writes a secret as plain text (Settings refuses the save when the keychain cannot
  encrypt, and offers **Encrypt now** for plain-text copies left by older versions);
  cross-machine workspace/project sync via a YouTrack Knowledge Base Article (self-healing against
  stale project ids, with a manual "Force resync from server" recovery action; a save keeps
  another computer's unrelated changes and reports a conflict, v1.8.2); workspace
  organisation, including an "+ Add projects" picker that shows each project's short name, with
  a search box that filters by short name or name and lists short-name matches first, and that
  reloads the project list each time it opens (v1.8.0), for moving projects between workspaces and a
  workspace delete that re-homes any projects it still holds (under per-workspace storage it also
  deletes the workspace's configuration article); the **Priority Desk** (Focus, Focus
  rank and Why now; Now/Next/Then cards; Choose next with *Not this week*; epic and Master Plan
  context; AI recommendations that change nothing until you act; and a read-only Daily Review);
  **read-only Jira boards** (a Jira connection in Settings whose Test names missing token scopes,
  Jira workspaces with their chosen projects and Jira boards — a board shows the issues its own
  saved filter picks — status filtering over every workflow status, status columns that can be hidden per workspace, a detail-panel key that opens the issue in Jira, per-project priorities and status mapping, a read-only detail panel, polling for
  fresh issues, and Priority Desk ranking kept in a local Runway database with export and
  import); one active workspace per computer, with per-workspace credential references and a
  per-workspace master plan; stand-ups scoped to the active workspace; **per-workspace
  configuration storage**, activated only on explicit confirmation (the shared
  `_vermilian-config` stays in use until then), with write guards on every computer;
  **Workspace Runways** (v1.7.0): each workspace's own ordered list of tickets, numbered Runway #,
  with sections and notes, All tasks sorts by Runway #, tracker priority and ticket ID, blockers
  and order conflicts, the Runway # on Desk cards, and an append-only Markdown schedule import;
  **Work in ConTower** (v1.8.2, announced in v1.9.0; optional and off by default): a button in the
  YouTrack and Jira ticket panels that asks ConTower, a separate desktop app on the same computer,
  to work that ticket;
  and light/dark themes.
- **Tested:** over 2,400 unit tests cover the core logic (board grouping/sorting/filtering, the timer
  state machine, API transforms, search query building, workspace-config sync, the Priority
  Desk's rank rules, Jira mapping and boards, board search and the Assignee filter, credential
  references and plain-text migration, workspace migration and storage activation), alongside an end-to-end (Playwright) suite over the board, detail panel,
  settings, timer, AI, stand-up, search, workspace-config sync, Priority Desk, Jira, Runway
  snapshot and workspace-storage flows, and Workspace Runways (the Runway view, sorts, blockers,
  the Markdown import and its repeat import, and a check that Runway, sort and import actions
  start no agent, tmux or ConTower process). A separate
  live acceptance harness (`app/e2e-live/`) runs selected Priority Desk cases against a real
  YouTrack server. Verified on Linux (Fedora 42) and macOS; the Windows build is
  published but less extensively exercised. Lint, the unit suite, and a full packaged build run in
  CI on every pull request into `main`, and so does the end-to-end suite, on a private display. The
  end-to-end suite is also run locally before a release.

## What it is

Vermilian is a cross-platform desktop app that connects to your self-hosted YouTrack via its REST API and provides a focused, opinionated interface for daily task and project management. YouTrack is the backend and source of truth; Vermilian is the client.

## Installation

Each release is published to [GitHub Releases](https://github.com/kevinpinscoe/vermilian/releases)
and to a package manager per platform. Pick your platform below.

### Linux — AppImage

Download `Vermilian-*-x86_64.AppImage` from the [latest release](https://github.com/kevinpinscoe/vermilian/releases/latest), then:

```bash
chmod +x Vermilian-*-x86_64.AppImage
./Vermilian-*-x86_64.AppImage
```

An AppImage is one self-contained file that runs on any modern x86_64 distribution — no install
step. For a desktop menu entry, use [AppImageLauncher](https://github.com/TheAssassin/AppImageLauncher).

> **Raspberry Pi (arm64):** the x86_64 AppImage will not run on a Pi. Build a native arm64 AppImage
> on a 64-bit Pi yourself — see [Target platforms](#target-platforms).

### macOS — Homebrew Cask

Requires [Homebrew](https://brew.sh). Add the tap once, then install the Cask:

```bash
brew tap kevinpinscoe/tap                 # add the tap (one time)
brew install --cask vermilian             # install Vermilian.app into /Applications

# later:
brew upgrade --cask vermilian             # update to the newest release
brew uninstall --cask vermilian           # remove
```

The tap + Cask in one line also works: `brew install --cask kevinpinscoe/tap/vermilian`.

Prefer a manual install? Download the Apple Silicon (arm64) `Vermilian-darwin-arm64-<version>.zip`
from the release, open it (Finder unpacks it to **Vermilian.app**), and drag **Vermilian.app** to
Applications. To update, replace it the same way; your settings, credentials and local data stay
where they are. (Intel Macs are not yet served — see [Target platforms](#target-platforms).)

Releases up to v1.9.0 shipped a `.dmg` instead. A copy installed from one updates in place from
the ZIP or the Cask. The `.zip` replaced the `.dmg` because the tool that built disk images
needed native modules compiled at install time (VERM-195).

> **Unsigned build:** Vermilian is not yet notarized with an Apple Developer ID, so Gatekeeper
> reports that the app "cannot be opened" or "is damaged." The Homebrew Cask clears the quarantine
> flag for you automatically. For a manual install, run this once after dragging it in:
>
> ```bash
> xattr -dr com.apple.quarantine /Applications/Vermilian.app
> ```

### Windows — Scoop

Requires [Scoop](https://scoop.sh). Add the bucket once, then install:

```powershell
scoop bucket add kevinpinscoe https://github.com/kevinpinscoe/scoop-bucket   # add the bucket (one time)
scoop install vermilian                                                       # install

# later:
scoop update vermilian                                                        # update to the newest release
scoop uninstall vermilian                                                     # remove
```

Prefer a manual install? Download and run the Squirrel `Vermilian-*Setup.exe` from the release.

## Highlights

These are the features that shape Vermilian. They are built and working; the app is feature-complete
against its spec and shipping as of v1.0.0 (see [Status](#status)):

- **Pomodoro focus timer** — a single-task focus tool built around ADHD work patterns. Running
  a timer puts the app into a focus mode; stopping it logs the elapsed minutes as a YouTrack
  work item. Defaults to Pomodoro cycles (25-minute work blocks, breaks, long break every four),
  with an open-ended mode as well.
- **monday.com-style board** — a high-density task board with colour-coded status, priority, and
  category chips, grouping, filtering, and sorting; table and Kanban views.
- **Layered credential sources** — read your YouTrack token from a shell command (e.g. a secrets
  manager), a file path, the OS keyring, or [OpenBao](RUNBOOK.md#openbao-credential-storage-verm-64),
  configured separately for each workspace.
- **Cross-platform desktop** — Linux (x86_64 AppImage), macOS (Apple Silicon `.zip`), and Windows.
  Intel macOS and Raspberry Pi / arm64 Linux can be built from source (see
  [Target platforms](#target-platforms)).
- **Workspace Runways** (new in v1.7.0) — each workspace keeps its own ordered list of tickets, numbered Runway #1, #2, #3…, with section
  headings and notes between them, on this computer. See [Workspace Runways](#workspace-runways).
- **Backup and restore** — **File ▸ Backup…** saves Vermilian's local data (both databases,
  settings and workspace files) to one portable ZIP, and **File ▸ Restore…** puts it back after
  checking it. The encrypted credential store and separate secret files are excluded.
  Configuration may contain sensitive information, including secrets embedded in
  credential-source commands. **Backups are unencrypted.** Keep backups private and restore only
  archives you trust. See
  [Backup and restore](RUNBOOK.md#backup-and-restore-verm-270).

## Workspace Runways

*New in v1.7.0.*

A Runway is a workspace's own ordered list of the tickets to work on, from either tracker. Its
tickets are numbered **Runway #1**, **#2**, **#3**… in order; sections and notes sit between them
and have no number. Each workspace has its own Runway, so one ticket can be #3 in one workspace
and #1 in another. Projects never move: putting a ticket on a Runway does not add its project to
the workspace.

- **Runway view** (the rail's **Runway**): add a ticket by key, link or search, at the end or at a
  chosen #; move it up or down, to a typed #, or by dragging; remove it. Numbers stay 1..N.
- **All tasks** shows each ticket's **Runway #** (a column on YouTrack, a badge on Jira cards) and
  a sort control: **Runway #**, **Tracker priority** or **Ticket ID**, ascending or descending,
  remembered per workspace on this computer. On YouTrack a sort replaces the status sections with
  one flat list; on Jira it orders the cards within each status column. Changing the sort never
  changes a Runway # or a tracker field.
- **Blockers:** each Runway ticket shows its own status, then **Ready**, **Waiting** (a prerequisite
  is open), **Blocked** (its own status says so), **Unknown** or **Done** (All tasks shows a badge
  only for **Waiting**, **Blocked** and **Unknown**). A blocker outside the Runway offers **Add KEY to Runway**; a prerequisite placed
  after its dependent shows **Order conflict** with **Move prerequisite above**. Nothing moves
  until you click.
- **Priority Desk:** Desk cards show their **Runway #**, and Runway and All tasks rows show their
  Desk slot (**Now**, **Next** or **Then**). The two are separate: Runway #1 is not the same as
  the Desk's Now.
- **Import from Markdown…** turns a schedule file into a preview: each `##` heading proposes a
  workspace, its list items become numbered tickets, `###` headings become sections and paragraphs
  become notes. Nothing is written until **Apply**, which backs up the Runway database first.
  Importing again into a Runway that already has rows only appends what is missing.
- **Export Markdown…** (beside Import) writes the workspace's whole Runway — every section, ticket
  and note in Runway order, whatever filter is showing — to a `.md` file that **Import from
  Markdown…** reads back as the same Runway. It works offline from the local Runway, also when the
  workspace configuration in YouTrack cannot be read, writes
  nothing to Vermilian or the tracker, and suggests `<workspace>-runway-YYYYMMDD-HHMMSS.md`.
  Tracker priority, dependencies and project associations are not Runway data and are not in the
  file; the result says so.
- **Find on Runways** (top bar, Ctrl+Shift+F / Cmd+Shift+F) answers "which Runways is this ticket
  on?": type a key or paste a ticket link, and every workspace's Runway holding it is listed with
  its Runway # and section. Choosing one opens that Runway at the row. Task detail shows the same
  list as **On Runways**. It reads only this computer's data and changes nothing.

A synthetic schedule:

```markdown
## Ship the offline reader

- [ ] https://yt.example.test/issue/READ-12 - Cache articles locally
- [ ] SYNC-3 - Conflict-free merge library

### Later

- Look at READ-9 again; it was the first attempt and is mostly obsolete.
```

The Runway database is local (`runway-metadata.sqlite` in the user-data directory) and travels
between computers only as a Runway snapshot (**Settings → Advanced**). Operations, backups and
recovery are in [RUNBOOK.md](RUNBOOK.md#runway-database-backups-and-recovery); the full rules are
in the [spec](spec/features/workspace-runway.md); step-by-step help is in the
[AI help desk](docs/ai-help-desk.md#workspace-runways).

## Screenshots

> Captured against built-in demo data — no real YouTrack instance required.

**Task board** — grouped by status, with priority and category chips:

![Vermilian task board, light theme](docs/screenshots/board-light.png)

**Dark theme:**

![Vermilian task board, dark theme](docs/screenshots/board-dark.png)

**Task detail panel** — inline field editing and a built-in Pomodoro timer:

![Vermilian task detail panel](docs/screenshots/task-detail.png)

**Pomodoro focus timer** — focus mode with a work-block countdown; stopping logs a YouTrack worklog:

![Vermilian Pomodoro focus timer](docs/screenshots/timer-focus.png)

**Settings** — the Connection section, with layered credential sources (shell command, file path, or OS keyring):

![Vermilian settings — connection](docs/screenshots/settings.png)

## Target platforms

| Platform | Artifact | Architecture | v1.0.0 |
| --- | --- | --- | --- |
| Linux (Fedora / Ubuntu) | AppImage | x86_64 | published |
| macOS (Apple Silicon) | `.zip` of `Vermilian.app` | arm64 | published |
| Windows 11 | Squirrel installer + Scoop | x86_64 | published |
| macOS (Intel) | `.zip` of `Vermilian.app` | x86_64 | build from source |
| Raspberry Pi OS | AppImage | arm64 (64-bit only) | build from source |

CI currently publishes Linux x86_64, macOS arm64, and Windows x86_64. The other two
architectures build natively from source with the same command (run on the target machine):

```bash
cd app
mise install && corepack enable pnpm
pnpm install
pnpm make
# Intel Mac  → app/out/make/zip/darwin/x64/Vermilian-darwin-x64-<ver>.zip
# 64-bit Pi  → app/out/make/AppImage/x64/Vermilian-<ver>-arm64.AppImage
```

Automated Intel-macOS (`macos-13`) and arm64-Linux (`ubuntu-24.04-arm`) runners are planned for a
follow-up release.

## Tech stack

| Layer | Choice |
| --- | --- |
| App shell | Electron (electron-forge) |
| UI framework | React 18 + TypeScript |
| Design system | [monday.com Vibe](https://style.monday.com) — React component library for monday.com-style UI |
| Package manager | pnpm |
| Diagramming | D2, Mermaid (Kroki) |

## Local development

The app lives in `app/`. The toolchain is pinned by `mise.toml` (Node 24.15.0); **pnpm comes from corepack**, not the system. Neither is active in a stock non-interactive shell, so each session needs the mise node bin on `PATH`:

```bash
# one-time
mise trust                 # trust the pinned mise.toml
mise install               # install Node 24.15.0
corepack enable pnpm       # enable pnpm 11 (uses the mise node)

# every session
export PATH="$HOME/.local/share/mise/installs/node/24.15.0/bin:$PATH"
```

Then, from `app/`:

```bash
pnpm install
pnpm start                       # run app in development (Electron + Vite HMR)
pnpm lint                        # ESLint
pnpm package                     # electron-forge bundle (no GUI needed)
./node_modules/.bin/tsc --noEmit # type-check only
```

System `/usr/bin/node` on Fedora is v22 — too old. Always use the mise-managed v24.

**pnpm 11.5 config gotcha:** `block-exotic-subdeps=false` in `app/.npmrc` is silently ignored by pnpm 11.5+ and `pnpm add` fails with `ERR_PNPM_EXOTIC_SUBDEP` on `@electron/rebuild`'s git subdep. The canonical form is `blockExoticSubdeps: false` in `app/pnpm-workspace.yaml`, mirroring how `nodeLinker` is configured there. The `.npmrc` line is kept as a legacy marker.

## Look and feel

Vermilian targets a **monday.com-style** visual experience: high-density boards, strong colour-coded status and priority chips, left-rail navigation, and inline editing without full-page reloads. The [monday.com Vibe Design System](https://style.monday.com) provides the React component library, theming tokens, and accessibility guidelines used throughout the app.

## Tuning dark mode colours

Theme colours are defined in `app/src/renderer/theme.ts`. Two independent palettes let the left nav and the main board have different text colours:

| Variable | Where it applies |
| --- | --- |
| `--nav-header-text-color` | Left rail — workspace name, "All tasks" link |
| `--nav-primary-text-color` | Left rail — project names |
| `--nav-secondary-text-color` | Left rail — folder names, issue-count badges |
| `--primary-text-color` | Board — task titles, column headers |
| `--secondary-text-color` | Board — issue IDs, secondary labels |

To tune colours live without editing source, use the Electron DevTools colour picker:

1. Run the app (`pnpm start` from `app/`).
2. Press **Cmd+Option+I** (macOS) or **Ctrl+Shift+I** (Linux/Windows) to open DevTools.
3. In the **Elements** panel, find `<style id="vermilian-theme-overrides">`.
4. Click any hex colour value — the browser's built-in colour picker opens.
5. Adjust until satisfied, then copy the final hex values back into `DARK_PALETTE` in `theme.ts`.

## Development approach

Vermilian is built spec-first using **Spec Driven Design (SDD)**. Feature specs in `spec/features/` define what the app must do before any code is written. Claude Code implements against those specs.

See [spec/README.md](spec/README.md) for the full SDD workflow.

## Phases

| Phase | Goal |
| --- | --- |
| 0 | Dev environment — tools installed, YouTrack API verified |
| 1 | SDD design — specs, wireframes, ADRs, API contracts |
| 2 | Coding — implement from specs |
| 3 | Testing — unit + E2E tests, cross-platform smoke tests |
| 4 | Public release — GitHub migration, CI/CD, first versioned release |

## Implementation notes — current increment

Phase 2 increment 1 (Foundation + Settings) is shipped but has a few known deviations from the specs/wireframes that will be cleaned up in follow-up work:

- **Confirmations are inline `AttentionBox` panels**, not Vibe `Modal` / `AlertDialog`. The Reset-to-defaults confirm is implemented; the **Cancel-with-unsaved-credentials confirm is not yet** (Cancel currently discards immediately).
- **Test connection messages** show the raw API error string rather than the friendly 401-vs-network strings the Settings spec calls for (e.g. *"Invalid token or insufficient permissions."*).
- **Theme switching** toggles `light-app-theme` / `dark-app-theme` classes on the app root div. These are the standard Vibe theme classes, but the visual switch has not been confirmed in a graphical session yet.
- **`blockExoticSubdeps` config moved** (see Local development above) — `app/.npmrc` keeps the legacy entry for older pnpm; pnpm 11.5+ requires the canonical form in `app/pnpm-workspace.yaml`.

## Repository Layout

```text
vermilian/
├── app/                    # Electron app root (electron-forge, Vite, React 18, Vibe)
│   ├── src/
│   │   ├── main/           # Electron main process modules
│   │   ├── renderer/       # React renderer — components, hooks, stores, API client
│   │   ├── shared/         # Types and utilities shared across processes
│   │   ├── main.ts         # Electron main process entry
│   │   ├── preload.ts      # Electron preload (contextBridge IPC)
│   │   └── renderer.tsx    # React app entry — mounts <App>
│   ├── forge.config.ts     # electron-forge config
│   ├── vite.*.config.ts    # per-process Vite configs
│   ├── pnpm-workspace.yaml # pnpm compat settings (must not be removed)
│   └── package.json
├── spec/
│   ├── features/           # authoritative feature specs (SDD workflow)
│   └── phases/             # phase-level specs with exit criteria
├── docs/
│   ├── adr/                # Architecture Decision Records
│   ├── architecture/       # D2 component diagrams
│   ├── design/             # D2 / Mermaid UI wireframes
│   └── requirements.md
├── cli/YouTrack/           # planned Go CLI (in progress)
├── mise.toml               # Node 24.15.0 toolchain pin
├── CONTRIBUTING.md
├── LICENSE
├── PLAN.md                 # active project's implementation plan (AI-executed, human-owned)
├── README.md
├── RUNBOOK.md
└── TODO.md                 # human task list / next steps
```

## Documentation

- [AI help desk](docs/ai-help-desk.md): how to perform each function, for AI agents
- [Requirements](docs/requirements.md)
- [Project plan](PLAN.md)
- [To-do / next steps](TODO.md)
- [SDD specs](spec/README.md)
- [Workspace Runways spec](spec/features/workspace-runway.md)
- [Architecture diagrams](docs/architecture/README.md)
- [UI wireframes](docs/design/README.md)
- [Architecture Decision Records](docs/adr/README.md)

## App icon

The default Electron icon can be replaced by dropping three files into `app/build/` and updating the forge config.

### Image requirements

| Platform | Format | Minimum size |
| --- | --- | --- |
| macOS | `.icns` | 1024×1024 source |
| Windows | `.ico` | 256×256 source (multi-resolution container) |
| Linux | `.png` | 512×512 (1024×1024 recommended) |

Start with a single 1024×1024 PNG and convert to the platform formats. Tools: [Iconset](https://iconset.io) (macOS app), `icotool` (Linux CLI), or the npm package `electron-icon-maker`.

### Wiring it up

**1.** Place the files:

```text
app/build/
  icon.icns
  icon.ico
  icon.png
```

**2.** Update `app/forge.config.ts`:

```ts
packagerConfig: {
  asar: true,
  icon: './build/icon',   // no extension — forge picks the right format per platform
},
// ...
new MakerZIP({}, ['win32', 'darwin']),   // macOS uses the app icon from packagerConfig
new MakerAppImage({ options: { icon: './build/icon.png' } }, ['linux']),
```

**3.** Set the runtime window icon in `app/src/main/window.ts` (shown in the taskbar/dock while the app is running, independently of the packaged installer icon):

```ts
new BrowserWindow({
  icon: path.join(__dirname, '../build/icon.png'),
  // ...
})
```

`pnpm start` picks up the window icon immediately; `pnpm make` bakes it into the installer packages.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR workflow and diagram conventions.

## License

Copyright © Kevin P. Inscoe.

Vermilian is licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`).
You may use, study, share, and modify it under the terms of that license; distributed
modifications must also be released under the GPL-3.0. See the [LICENSE](LICENSE) file for
the full text, or <https://www.gnu.org/licenses/gpl-3.0.html>.
