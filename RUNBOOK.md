---
title: RUNBOOK.md — Vermilian
tags: [runbook, operations]
vault_link: runbooks/home-kinscoe-projects-public-vermilian.md
source_path: /home/kinscoe/Projects/public/vermilian/RUNBOOK.md
---

> 📓 Indexed in the PKM knowledge vault at `runbooks/home-kinscoe-projects-public-vermilian.md` (symlink → this file).

# RUNBOOK.md — Vermilian

## Metadata

| Field | Value |
| --- | --- |
| **Owner** | Kevin P. Inscoe |
| **Last Updated** | 2026-12-04 |
| **Last Tested** | 2026-05-22 |
| **Expected Duration** | 2–5 min (first run); 15–30 s (subsequent runs) |
| **Risk Level** | Low |
| **Repo** | `git@github.com:kevinpinscoe/vermilian.git` |

---

## Purpose

Day-to-day development operations for Vermilian — starting, building, packaging, and troubleshooting the Electron desktop app.

---

## When to Use This Runbook

- **Use when:** starting the dev server, building a release package, or recovering from a broken install.
- **Do NOT use when:** working on bash scripts (`scripts/YouTrack/`) or the Go CLI (`cli/YouTrack/`) — those have no build step.

---

## Prerequisites

- [ ] Node.js 24 LTS on `$PATH` — `node --version` → `v24.x.x`
- [ ] pnpm on `$PATH` — `pnpm --version` → `11.x`
- [ ] Display available (Electron is a GUI app) — `echo $DISPLAY` → `:0`
- [ ] OpenBao reachable; YouTrack token at `app/YouTrack` (field: `token`) in OpenBao

---

## Stack

| Component | Details |
| --- | --- |
| **App shell** | Electron 45 via electron-forge 8 |
| **Renderer** | React 18 + TypeScript 5 + Vite 5 |
| **Design system** | monday.com Vibe (`@vibe/core` 4, `@vibe/icons` 4) |
| **Package manager** | pnpm 11 (hoisted linker — see note below) |
| **External services** | YouTrack REST API at `https://youtrack.example.com` |
| **Credentials** | API token in OpenBao `app/YouTrack` (field: `token`) — retrieved at runtime via `bao` |

---

## Step-by-Step Procedure

### Step 1 — Start the development server

**Why:** Launches Electron with Vite HMR so renderer changes hot-reload without restarting.

From the repo root (convenience wrapper):

```bash
./run.sh
```

Or directly from `app/`:

```bash
cd ~/Projects/private/vermilian/app
pnpm start
```

**Expected output:**

```text
✔ Found pnpm@11.x
✔ Checking your system
[@electron-forge/plugin-vite] target built src/preload.ts
[@electron-forge/plugin-vite] target built src/main.ts
```

An Electron window titled **Vermilian** opens displaying the ThemeProvider placeholder. DevTools open automatically (remove `mainWindow.webContents.openDevTools()` from `src/main.ts` to disable).

**If this fails:** See Troubleshooting below.

---

### Step 2 — Build a release package

```bash
cd ~/Projects/private/vermilian/app
pnpm make
```

Output artifacts land in `app/out/make/`. On Fedora the maker produces an `.AppImage`
(Linux ships AppImage only — see [Release process](#release-process)). On macOS it
produces a `.zip` holding `Vermilian.app` (VERM-195 replaced the `.dmg`); on Windows, a
Squirrel `Setup.exe` plus a portable `.zip`.

**Build identification (VERM-197).** About (click the version in the top bar or in the
Settings footer) shows the version, channel, commit, build date and platform, and **Copy build
information** copies them as plain text for agent sessions and defect reports. Channel, commit
and date are stamped at build time from `VERMILIAN_BUILD_CHANNEL`, `VERMILIAN_BUILD_COMMIT` and
the optional `VERMILIAN_BUILD_DATE`; platform is read from the running app. Each value is
validated, so none can carry a path, username, hostname or credential.

| Build | Command | About shows |
| --- | --- | --- |
| Stable | `release.yml` on a pushed tag | `stable`, the tagged commit |
| Preview (FLDW only) | `pnpm make:preview` | `preview`, HEAD |
| Development | `pnpm make`, `pnpm package`, e2e builds | `development`, `unknown` |

`pnpm make:preview` refuses to build when the working tree has uncommitted or untracked
changes, when HEAD is not merged into `origin/main` (run `git fetch` first), or on any OS other
than Linux (no macOS preview until VERM-195 is verified). Extra arguments go to
`electron-forge make`.

---

### Step 3 — Verify TypeScript compiles cleanly

```bash
cd ~/Projects/private/vermilian/app
./node_modules/.bin/tsc --noEmit
```

**Expected output:** No output (exit 0). All errors are clean.

---

### Step 4 — Run ESLint

```bash
cd ~/Projects/private/vermilian/app
pnpm lint
```

---

### Step 5 — Run the unit tests

```bash
cd ~/Projects/private/vermilian/app
pnpm test
```

**Expected output:** Vitest reports all suites passing (e.g. `Test Files  2 passed`). Runs in ~0.3s from source — no packaging needed. E2E (`pnpm test:e2e`) always packages an e2e build first (`e2e/package-e2e-build.sh`, `VERMILIAN_E2E_BUILD=1`) and runs on its own private display ("E2e tests and the desktop" below).

**E2E profile directories.** Each e2e run gets one folder, `vermilian-e2e-run-*`, in `$TMPDIR`
(`/tmp` by default). Every Electron profile of the run goes inside it. For the length of the run,
`TMPDIR`, `TMP` and `TEMP` point at that folder, so any temp folder a spec makes, and Chromium's own
temp files, land there too (VERM-112). The folder is removed when the run ends, pass or fail. A
killed run leaves that one folder behind; the next run removes any `vermilian-e2e-*` folder older
than an hour, including the loose ones left by runs before VERM-54.

After the last test, a cleanup check runs:

- If the run's own folder cannot be removed, the run fails and prints its path.
- If new e2e folders (`vermilian-e2e-*`, `verm-e2e-*`, `verm<N>-e2e-*`, `vermilian-live-profile-*`)
  appeared in the real temp directory during the run, it prints a warning listing them. It leaves
  them in place, since another lane's run may own them. A warning naming one of this branch's specs
  means that spec wrote outside the run folder, for example to a hard-coded `/tmp`.

Screenshots taken as PR evidence (the Runway snapshot import previews) go in one folder per worker,
`evidence-w<N>` inside the run folder, and are removed with it. Each capture gets its own file name:
a repeated name or a retry is saved as `name-2.png`, `name-3.png` and so on, never over an earlier
one.

- Set `VERMILIAN_E2E_KEEP_PROFILES=1` to keep the run folder (profiles and screenshots) for
  debugging. The run prints the folder's path and each evidence folder in it. It also keeps the
  live harness's `vermilian-live-profile-*` profile.
- Set `VERMILIAN_E2E_EVIDENCE_DIR=<dir>` to write the screenshots to `<dir>` instead and keep them.
  Captures from earlier runs in the same folder are not overwritten.

---

### Step 6 — Live acceptance harness

A pilot that runs selected Priority Desk checklist cases against a real YouTrack server.
`app/e2e-live/HARNESS.md` covers its design, settings, the server setup it still needs, and the
open decisions. Its reports are supporting evidence only. VERM-10's comments are the acceptance
record.

**Never package in the checkout that holds the human-acceptance build.** Use a worktree.
`test:live:package` refuses if `out/` holds the pinned build.

```bash
cd <worktree>/app
pnpm test:live:package                       # dev build + out/live-build-info.json (source commit)
pnpm test:e2e                                # deterministic suite (fake YouTrack)
pnpm exec playwright test e2e/timer.spec.ts  # one deterministic spec
```

Run the live suite. Settings come from the environment; see `HARNESS.md` → *Settings*.

```bash
export VERMILIAN_LIVE_EVIDENCE_DIR=~/evidence/VERM-10
pnpm test:live                                    # every live case, serially
pnpm test:live -g "A5/A6"                         # one checklist case, by ID
pnpm test:live -g "B9"                            # both B9 cases
pnpm test:live -g HARNESS                         # self-test only; needs no server
VERMILIAN_LIVE_EXECUTABLE=~/Projects/public/vermilian/app/out/Vermilian-linux-x64/Vermilian \
  pnpm test:live                                  # against the pinned acceptance build
```

When the app's token comes from a broker that renders it into a temporary file for the life of
one command, run the suite inside that command so the file exists throughout. The profile sets
`VERMILIAN_LIVE_APP_TOKEN_FILE`:

```bash
parzival exec --as ai youtrack-vermilian-harness -- pnpm test:live
```

Do not pass `--reporter`. It replaces the configured reporters, so no `results.md`, manifest or
HTML report is written.

**Expected output:** the run ends by printing its evidence directory,
`$VERMILIAN_LIVE_EVIDENCE_DIR/<UTC timestamp>/`. That directory holds:

| File | Contents |
| --- | --- |
| `results.md` | One row per checklist ID (Pass, Fail, Blocked or Not run), with expected and observed behavior |
| `manifest.json` | Build and environment identity |
| `test-output/` | Traces, screenshots, app logs, and server values before and after |

Without the server setup in `HARNESS.md` → *Server setup*, every checklist case reports
**Blocked** with the failing preflight check, and the run exits non-zero. That is expected.

To open the evidence:

```bash
less <run dir>/results.md
pnpm exec playwright show-report <run dir>/html
pnpm exec playwright show-trace <run dir>/test-output/<test>/trace-launch-1.zip
```

---

## Verification

```bash
pnpm start
```

**Success criteria:** Electron window opens with "Vermilian — YouTrack desktop client" text; no errors in the DevTools console; Vite HMR active (editing `src/App.tsx` reloads the window without restart).

---

## Release process

Releases are tag-driven. Pushing a signed `vMAJOR.MINOR.PATCH` tag triggers
`.github/workflows/release.yml`. Building and publishing are separate jobs with separate
privileges (VERM-195 Part 2):

0. **authorize**: `app/scripts/verify-release-tag.sh` refuses the run unless the tag is an
   **annotated tag signed by a key in `.github/release-signers`**, fetched from origin and
   pointing at the run's commit. A tag name alone is not authorization: anything able to push
   to the repository can push a tag called `vX.Y.Z`. A lightweight tag, an unsigned tag or one
   signed by any other key builds nothing and publishes nothing. The publish job checks the
   tag again before it uploads.
1. **build**: one job per platform builds the native artifacts: Linux AppImage (x64 and
   arm64), an Apple Silicon macOS `.zip` of `Vermilian.app`, and a Windows Squirrel installer
   plus a portable `.zip`. Each uploads them as workflow artifacts, with a `manifest.json`
   giving each file's size and sha256 and the build's provenance: run ID and attempt, commit,
   ref, runner OS, architecture and image, and the Node, pnpm, Electron and Forge versions.
2. **verify**: `app/scripts/release-artifacts.mjs verify` refuses the set unless:
   - it is complete: every expected platform and architecture, and no other;
   - the file names are exactly the expected ones for the version;
   - each file's size and sha256 match its manifest, and each AppImage's ELF architecture is
     the expected one;
   - every manifest names this run and this commit.
   
   It then proves the gate works on the real artifacts: a copy with one file altered, a copy
   with one platform missing and another run ID must all be refused.
3. **publish** (tag pushes only):
   - checks that the tag points at the run's commit;
   - verifies the artifacts again;
   - uploads them and `checksums.txt` to a **draft** release. A draft is reused on a re-run;
     a published release is never changed;
   - checks that the draft holds exactly those files, and that each downloads back matching
     `checksums.txt`;
   - only then publishes the release.
4. **channels** (tag pushes only) commits the Homebrew **Cask** to `kevinpinscoe/homebrew-tap`
   and the **Scoop** manifest to `kevinpinscoe/scoop-bucket`. It uses the names and sha256
   values the publish job verified, and downloads nothing.

**Dry run.** A pull request that changes `release.yml`, `release-artifacts.mjs`,
`verify-release-tag.sh`, `.github/release-signers` or `forge.config.ts`, or a manual run
(**Actions → Release → Run workflow**), runs **authorize**, **build** and **verify** only:
- **authorize** checks the check: v1.9.0 must be authorized, and v1.9.0 on another commit, a
  lightweight tag and an unsigned annotated tag must be refused;
- nothing is uploaded to a release and no channel changes;
- its builds are stamped `development`, not `stable`;
- its artifacts expire after 7 days and are not releases: do not install or distribute them.

**What each job can reach** (reviewed for VERM-195 Part 2):

| Job | `GITHUB_TOKEN` | Other secrets | Installs or runs |
| --- | --- | --- | --- |
| authorize | `contents: read`, not kept on disk | none | `git` and `ssh-keygen` only |
| build | `contents: read`, not kept on disk (`persist-credentials: false`) | none | the lockfile's dependencies (no cache), Forge `make` |
| verify | `contents: read`, not kept on disk | none | `node` built-ins only; reads the artifacts, never runs them |
| publish (`release` environment) | `contents: write`, only in the steps that call `gh` | none | nothing installed or built; reads the artifacts, never runs them |
| channels (`release` environment) | no permissions | `HOMEBREW_TAP_TOKEN`, `SCOOP_BUCKET_TOKEN` | `git` only |

The workflow's default permissions are none, and each job asks for its own. Before Part 2, every
job had `contents: write`, and the build jobs held it while running dependency install scripts
and the Forge build. The channels job also held `contents: write` while using both tap tokens.

These checks narrow what a single compromised step can do. A dependency or build step that is
compromised can no longer publish, change the release or push to the tap. A package swapped
after its build is refused. **They do not prove an artifact is uncompromised.** A compromised
dependency, runner or toolchain inside a build job still produces a package whose checksum
matches its manifest, and passes every check. The tap and bucket tokens are personal access
tokens: their scope is set where they were created, not by this workflow. Keep each limited to
its one repository.

**Where each guarantee comes from.**
- **Tag authorization** rests on the signing key, `~/.ssh/id_ed25519_signing` on the FLDW. Anyone
  who can use that key can authorize a release, and anyone who can change
  `.github/release-signers` on main can add a key. Main has no branch protection, so repository
  write access is still the root of trust.
- **Publication credentials:** the tap and bucket tokens must be secrets of the `release`
  environment, whose deployment policy admits only `v*` tags. Then no pull request or branch
  run can read them, even from an edited workflow. As repository secrets, any workflow on any
  branch could read them.
- **What the dry run does not exercise:** the publish and channels jobs, and real publication.
  They run only on a signed tag push.

Linux ships AppImage only — `.deb`/`.rpm` are intentionally not produced, because the
`apt`/`rpm` index repos store package files in git and ~100 MB Electron packages would
bloat them. The macOS `.zip` is unsigned (no Apple Developer ID); the Cask clears the
Gatekeeper quarantine flag on install.

**macOS ships a `.zip`, not a `.dmg` (VERM-195).** The dmg maker (`appdmg`) needed two native
modules, `fs-xattr` and `macos-alias`, which built from source during `pnpm install`. That
made node-gyp download the Node headers archive and unpack it with node-tar before checking its
checksum, on every Mac install and on the release runner. The ZIP maker uses the system `zip`
(symlinks and file modes kept) and builds nothing. The package inspection in
`sqlite-packaged-check.yml` now fails if any platform builds natively during install. That
check runs without a dependency cache, because a restored cache can hide a build. On macOS it
also extracts the ZIP with `ditto` and `unzip` and checks the app against the packaged one, and
against the previous release's `.dmg`: same files, modes, symlinks, `Info.plist` identity,
signature state and Gatekeeper result. Do not add a maker or dependency that builds natively
without a security review (*Dependency maintenance*).

Upgrades are unaffected. The bundle identifier (`com.electron.vermilian`), name and executable
are the same as the `.dmg` releases', so a copy installed from a `.dmg` is replaced in place.
Its data stays in `~/Library/Application Support/Vermilian`.

### Required secrets (`release` environment)

The tap and bucket tokens live in the **`release`** environment (**Settings → Environments →
release**). Its deployment branches and tags are **Selected**, with only the tag rule `v*`. Do not
keep them as repository secrets as well. To set it up once:

```bash
R=kevinpinscoe/vermilian
gh api -X PUT repos/$R/environments/release --input - <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
gh api -X POST repos/$R/environments/release/deployment-branch-policies -f name='v*' -f type=tag
gh secret set HOMEBREW_TAP_TOKEN --env release --repo $R   # prompts for the value
gh secret set SCOOP_BUCKET_TOKEN --env release --repo $R
gh secret delete HOMEBREW_TAP_TOKEN --repo $R && gh secret delete SCOOP_BUCKET_TOKEN --repo $R
```

| Secret | Purpose |
| --- | --- |
| `HOMEBREW_TAP_TOKEN` | Push the Cask commit to `homebrew-tap` (channels job only) |
| `SCOOP_BUCKET_TOKEN` | Push the manifest commit to `scoop-bucket` (channels job only) |
| `GITHUB_TOKEN` | Auto-injected; writes the release in the publish job only, read-only elsewhere |

### Cut a release

```bash
# 1. Bump app/package.json "version" to the new MAJOR.MINOR.PATCH
# 2. Update CHANGELOG.md
# 3. Commit (signed), then create and push a signed tag:
git tag -s vX.Y.Z -m "Release vX.Y.Z"
git push origin main
git push origin vX.Y.Z          # this push triggers the release workflow
```

Sign the tag with the key in `.github/release-signers` (`~/.ssh/id_ed25519_signing`), or the
release refuses it. Verify it first with
`git -c gpg.ssh.allowedSignersFile=.github/release-signers tag -v vX.Y.Z`. To rotate the key,
change `.github/release-signers` on main in its own reviewed pull request before tagging. Watch the run with
`gh run watch --repo kevinpinscoe/vermilian`.

---

## Backup and restore (VERM-270)

A simple, manual backup of this computer's Vermilian data to one ZIP file. Not a
disaster-recovery system: no schedule, rotation or incremental copies.

**Credentials and backups.** The encrypted credential store and separate secret files are
excluded. Configuration may contain sensitive information, including secrets embedded in
credential-source commands. Backups are unencrypted. Keep backups private and restore only
archives you trust. The Backup… success message, the Restore… confirmation and the manifest's
first exclusion say the same.

**One at a time.** Backup… and Restore… each hold one shared slot for their whole run, dialogs
included. A second Restore…, or a Backup… while a restore waits for its confirmation, is refused
with a message ("… is in progress. Wait for it to finish, then try again."). Once confirmed, the
restore's whole apply, any put-back and its result message run in **one exclusive turn of the
application write gate**. Some saves do not take that gate (the active workspace, the workspace
layout, the storage mode, the field identity, and the state database's own operations), so the
restore also holds the settings files and the state database's queue. No other write lands
between its steps, or between its result and the restart (VERM-272).

### Backup (VERM-271)

**File ▸ Backup…** opens a Save As dialog suggesting `vermilian-backup-YYYYMMDD-HHMMSS.zip` in
Documents. Vermilian then writes, in one turn of the application write gate:

| Entry | What it is |
| --- | --- |
| `manifest.json` | Format, app version, time, storage mode, installation, notes, exclusions, and every file's size and SHA-256 (absent files recorded as absent) |
| `vermilian-state.sqlite` | The state database: online-backup copy, self-contained (no `-wal`), recorded inside as a `zip-backup`, verified by `integrity_check` and the journal read-back |
| `runway-metadata.sqlite` | The Runway database as a Runway snapshot (the format the snapshot import restores) |
| `app-config.json`, `workspace-storage.json`, `active-workspace.json`, `workspace-config.json`, `field-identity.json` | Settings, storage mode, active workspace, workspace layout cache, Affected host field pin, when present |

Never included: the encrypted credential store (`credentials/`) and separate secret files, timer
recovery files, automatic database backups, recovery copies, caches and locks. The settings files
are copied as they are, with the credential reference names and the commands and paths that
resolve them, so **a secret embedded in a credential-source command is in the backup**. Before workspaces move to this computer, the
manifest and the success message say that workspace configuration held in YouTrack is not in the
backup.

The ZIP is written to a hidden `.…partial` file beside the destination, flushed, read back and
checked entry by entry against the manifest, and only then renamed into place (mode `0600`).
Cancel writes nothing; a failure says why and leaves no partial file, and an existing file of the
same name is only ever replaced through the Save dialog's own confirmation. A state database that
is damaged or being recovered is refused, not copied. Check a backup by hand with
`unzip -l <file>` and `unzip -t <file>`.

**Test archive for the macOS check (VERM-277).** On the FLDW, from `app/`:
`VERMILIAN_E2E_KEEP_BACKUP=<dir> pnpm test:e2e backup` runs the isolated backup spec and copies the
ZIP it made, from synthetic data only, to `<dir>/vermilian-backup-fedora-e2e.zip`.

### Restore (VERM-272)

**File ▸ Restore…** asks for a backup ZIP. It is refused while a timer is running or an edit is
unsaved. Anything a quit would save automatically is saved first. Then, before anything changes:

1. **The archive's directory is checked, before anything is decompressed.** It must be a plain
   single-file ZIP (no encryption, no ZIP64, no trailing data, no overlapping entries) with at
   most 8 entries. Every entry must be a plain known file name, so no `..`, absolute names,
   folders or links, and no two names may be the same even after case folding, Unicode
   normalization and trailing dots or spaces. Each entry may declare at most 512 MiB, the
   manifest at most 1 MiB, and all of them together at most 1 GiB.
2. **The manifest, then the files.** The manifest alone is decompressed; the archive must hold
   exactly the files it lists, at the sizes it records. Each file is then decompressed with a
   hard stop at its declared size, and every SHA-256 must match. Both databases must pass
   `integrity_check`, be Vermilian's own, and not be newer than this build. The settings files
   must be JSON, and `workspace-storage.json` must not be for a newer build and must match the
   manifest's storage mode. Valid files are extracted into `backup-restore-staging/` in the data
   directory, which is removed afterwards.
3. **The existing guards run.** The backup's workspace storage mode must be this computer's: a
   restore never moves a computer between legacy, per-workspace and machine-local storage (only
   activation and the migration do, ADR-0015), and it never writes `workspace-storage.json`, so
   the minimum build is never changed either (VERM-249); a machine-local backup that needs a
   higher minimum build than this computer records is refused. No unfinished coordinated
   operation or migration may hold a workspace lock, and the locks must be readable (the
   application write gate's own check, failing closed). The state database's restore preview
   (VERM-175) must pass with no blockers: no held or uncertain worklog (`timer-recovery-*.json`),
   no newer data, and no minimum build it would lower.
4. **Kevin confirms.** The confirmation names the backup's time, app version, platform and storage
   mode, and which databases and settings files will be replaced, added or removed, and says the
   storage setting is kept. It also names the backup's workspaces, any quarantine of another
   installation's unfinished operations, any credential problems, and the credential warning
   above.
5. **Everything is checked again, inside the gate turn.** The restore takes one exclusive turn
   of the application write gate and, before changing anything: no timer may be running and no
   edit unsaved, the backup file must have the same
   SHA-256 as when it was checked, its extracted copy must still match the manifest, each of this
   computer's settings files (the storage setting included) must be as it was when the
   confirmation was prepared, and no workspace lock may have been taken since. Any difference
   refuses with *Nothing was restored … Nothing was changed*; choose Restore… again.

The restore then runs through the existing paths:

1. The state database, through the state database restore, which keeps a `pre-recovery` backup in
   `state-backups/` and checks its own preview is still current.
2. The Runway database, through the snapshot import, which keeps an automatic backup in
   `runway-backups/`.
3. Each settings file, checked unchanged since the confirmation, kept as
   `<file>.pre-restore-<UTC>-<random>` beside it and then replaced atomically. A file the backup
   lacks is removed after it is kept. A file that changed while the restore ran is not
   overwritten: the restore stops and puts back what it had done.

If a step fails, what the steps had changed is put back from what they kept, and each put-back is
verified (the Runway data must match its pre-restore fingerprint; each settings file is read back).
A failure *after* a replacement already happened counts as a change: a Runway import that fails
after it committed, or whose result cannot be read, is put back from its pre-import backup, and a
settings file that is not provably as it was is put back from the bytes kept before. The message
then says exactly what happened, and never more:

- *The restore did not complete. What it had changed was put back.* lists what was restored and
  then put back.
- *The restore did not complete, and not everything could be put back.* lists what was put back,
  then each item **not** put back (or not verified as put back) with the reason and where its
  kept copy is, and Vermilian restarts so that it reads what is now on disk. A state database replacement that failed part-way is reported this way too, since
  it may already have happened.
- Both list the copies of the data that was there before (state database backup, Runway backup,
  each `.pre-restore-…` file), so it can be put back by hand with the steps below.

Vermilian then restarts on the restored data, with the same command line. An AppImage is started
again by its own file (`$APPIMAGE`), so do not move or rename that file during a restore. If
Vermilian does not reopen, open it by hand: the data is already restored. That one start is
unpacked rather than mounted (`--appimage-extract-and-run`), because a process Electron relaunches
may not use the setuid `fusermount`. Until Vermilian is next closed and opened normally, it
therefore runs from `appimage_extracted_…` in the temporary directory (safe to delete once
Vermilian is closed), and a credential-source command that relies on a setuid or setgid program
(`sudo`, or a setgid `op`) may fail; close and reopen Vermilian if so.

Until the old process exits, every other write stays held: a change made or saved in the
background after the restore was confirmed is **dropped**, so it cannot overwrite the restored
data. The same applies when a failed restore ends in a restart. After a
failed restore that needs no restart, the held writes go ahead. The quit waits for none of them,
and a hard exit follows after 10 seconds if it does not finish.

A restore never changes the encrypted credential store or separate secret files on this
computer. Settings files from the backup, including any credential-source commands in them, do
replace this computer's, so restore only archives you trust. Nothing is sent
to a tracker and no worklog is submitted. Before workspaces move to this computer, workspace
configuration is read from YouTrack again after the restart.

The simplest way to undo a restore is to choose **File ▸ Backup…** before restoring, then restore
that ZIP. The kept copies are also there:

- the state database: the `pre-recovery` backup in `state-backups/`, restored through the state
  database recovery path (*Recovery: what "restore" means* below);
- the Runway database: the newest file in `runway-backups/`, restored with **Settings → Advanced →
  Import Runway snapshot…**;
- each settings file: copy its `.pre-restore-…` file back while Vermilian is closed.


## Runway database, backups and recovery

### What the Runway database holds

`runway-metadata.sqlite`, in Vermilian's user-data directory (**Settings → Advanced → Open config
folder**), is local to this computer and holds, for **every** workspace:

| Table | What it is |
| --- | --- |
| `runway_item` | Each workspace's **Workspace Runway**: its ordered tickets (YouTrack and Jira), sections and notes (v1.7.0) |
| `runway_entry` | Jira workspaces' Priority Desk metadata: Focus, Focus rank, Why now |
| `dismissal` | Jira workspaces' "Not this week" dismissals |

It does **not** hold:

- **Workspace configuration** — workspaces, their names, folders, projects and credential
  references live in `_vermilian-config` or the per-workspace articles (see
  [Per-workspace configuration storage](#per-workspace-configuration-storage-verm-53)), and the
  active workspace in `active-workspace.json`.
- **Tracker data** — tickets, their fields and their links stay in YouTrack and Jira. YouTrack
  workspaces keep their Priority Desk metadata in YouTrack custom fields.
- **Credentials** — see [OpenBao credential storage](#openbao-credential-storage-verm-64) and
  Settings.

Nothing in this section ever writes to YouTrack or Jira.

**Process boundary (VERM-106).** Runway, sort and import actions never start an agent (such as
Claude Code), never send input to tmux and never invoke ConTower. The only process they can start
is a workspace's own **shell-command credential**, which runs when a ticket read needs that
workspace's token, exactly as it does for the board. `e2e/runway-process-boundary.spec.ts` checks
this with an e2e-build-only process recorder.

### Exporting a snapshot (VERM-50)

1. Open **Settings → Advanced → Export Runway snapshot…**.
2. Choose a new file name. The suggested name is
   `vermilian-runway-YYYYMMDD-HHMMSS.sqlite` in your Documents folder.
3. A toast reads "Exported Runway snapshot (N entries, M dismissals) to …". The counts are Jira
   Desk entries and dismissals only; the file also holds every workspace's Runway rows.

What the snapshot is:

- The whole database, every workspace and both trackers' Runway rows, as an ordinary SQLite file
  with the same schema, `application_id` (`VRML`) and `user_version` (2) as the live one, plus a
  `runway_snapshot_info` table recording when and on which computer it was exported. It is the
  format the snapshot import (below) restores.
- Taken with SQLite's online backup, so Vermilian keeps reading and writing the live database while
  it runs. The live file is never copied directly.
- Verified before it appears: the copy must pass `PRAGMA integrity_check` and carry the Runway
  `application_id` and a supported schema version.

It never replaces an existing file. If the chosen name already exists (even after the save dialog
asked to replace it), the export is refused and the existing file is left untouched; choose a new
name. A cancelled or failed export leaves no file behind.

The finished snapshot is published with a single hard link, so it appears complete or not at all.
A folder whose filesystem has no hard links (FAT/exFAT drives, some network shares) is refused
with "No snapshot was created … Choose a folder on a local disk" rather than written by a copy
that could be seen half-finished. Export to a local disk, then copy the file wherever it needs to
go.

Verify a snapshot by hand:

```bash
sqlite3 -readonly vermilian-runway-20261115-090507.sqlite \
  'PRAGMA integrity_check; PRAGMA application_id; PRAGMA user_version;
   SELECT count(*) FROM runway_entry; SELECT count(*) FROM dismissal;
   SELECT count(*) FROM runway_item;'
# Expect: ok, 1448234316 (VRML), 2, then the three row counts.
```

### Automatic backups and retention

Two operations back up the whole live database first, verified, with the same export:

- a **snapshot import** (below), before it replaces anything;
- a Markdown import's **Apply** (VERM-104), before it creates a workspace or writes a row.

Both write `runway-backups/runway-before-import-YYYYMMDD-HHMMSS.sqlite` in the user-data
directory (local time, with a `-2`, `-3` … suffix if that name exists; never overwritten). If the
backup fails, nothing is changed. Every backup is an ordinary snapshot, restorable as below.

The two share one pool: the **10 newest** `runway-before-import-*.sqlite` files are kept, and older
ones are removed after a successful snapshot import and after each Apply backup is written (even if
that Apply is then refused or fails). The backup just written is never removed. Nothing else in
`runway-backups/` (manual exports, other files, links, folders) is ever removed. Export a snapshot
by hand to keep a recovery point longer.

### Importing a snapshot (VERM-51)

Importing replaces the whole Runway database — **every** workspace's Runway order, and Jira Desk
metadata and dismissals — with the snapshot's. Nothing is sent to Jira or YouTrack, and workspace
configuration is not touched.

1. Open **Settings → Advanced → Import Runway snapshot…** and choose a snapshot file.
2. Vermilian reads the file once into a private copy in `runway-import-staging/` (user-data
   directory) and checks the copy: `integrity_check`, the `VRML` application ID, schema version 1
   or 2 (a newer one is refused), a schema identical to that version's (extra triggers, views or
   indexes are refused), Jira-only Desk issue IDs, dense 1..N Runway order rows, and a dry run that
   inserts every row under the live constraints. A version 1 snapshot is upgraded to version 2 in
   the staged copy only. A file that fails is refused before any preview.
3. **Replace all Runway metadata?** shows **File**, **Snapshot version**, **Exported by
   computer**, **Export time**, **File last modified (file metadata, not the export time)**,
   **Snapshot holds** and **Will replace (current)** (row counts), and **Backup of current data
   first, in**. A version 1 snapshot shows *Version 1 — will be upgraded to version 2 on import*
   and *Not recorded (version 1 snapshot)* for the computer and time. Before you can confirm,
   **Local Runway changes may be lost** warns when this computer has changes newer than the
   snapshot, or when Vermilian cannot tell. **Cancel** changes nothing.
4. **Replace Runway data**:
   - the chosen file must still be byte-identical to what was previewed, otherwise the import is
     refused ("changed after it was previewed");
   - the current database is backed up as above. If the backup fails, nothing is imported;
   - the replacement is one SQLite transaction on the live connection (`ATTACH`, `BEGIN
     IMMEDIATE`, `DELETE`, `INSERT … SELECT`, `COMMIT`): every row is re-checked by the live
     constraints, and any failure rolls back with the live data unchanged. Runway writes wait while
     it runs, and if live data changed after the backup the import is refused;
   - the result is verified (`integrity_check` and a row-by-row comparison with the snapshot), and
     a toast reads "Imported Runway snapshot (…). Previous data backed up to …".
5. One import at a time: while an import runs, a new preview, a second confirmation (from any
   window) and a cancel are refused or ignored with "A Runway snapshot import is already running",
   and the running import's staged copy is removed only when it finishes, succeeded or failed.

| Message starts with | Meaning | Live data |
| --- | --- | --- |
| This file is not an SQLite database / not a Vermilian Runway snapshot | Wrong file | Unchanged |
| Snapshot failed integrity_check | Corrupt file | Unchanged |
| Snapshot schema vN is newer / cannot be imported | Different Vermilian version | Unchanged |
| Snapshot schema does not match / breaks a Runway rule | Edited or damaged file | Unchanged |
| Nothing was imported: … changed after it was previewed | File replaced or edited after the preview; choose it again | Unchanged |
| Nothing was imported: the backup … could not be written | Disk or permission problem in the user-data directory | Unchanged |
| Nothing was imported: … busy / changed while the backup was being written | Try again | Unchanged |
| The snapshot was imported but the result did not verify | Restore the named backup as below | Replaced; restore the backup |

### Markdown import Apply (VERM-104, VERM-105)

*New in v1.7.0.*

**Import from Markdown…** (Runway view) previews a schedule file; **Apply** writes it. Apply:

1. reads every numbered ticket again on its group's connection and, for an existing destination,
   the tickets already on that Runway; anything changed since the preview sends the group back;
2. backs up the whole database (above);
3. creates the new workspaces — each copies only its chosen workspace's tracker connection and
   credential reference; no projects, no AI credential;
4. in one transaction, **appends** to each destination what it does not have yet, after checking
   every destination's rows are still exactly the ones the preview compared. Nothing already on a
   Runway moves, changes or is removed, so no Runway # changes.

If Apply fails, no partial set of Runway rows is committed. Any backup already created is kept.
Vermilian attempts to remove the workspaces this Apply created. If cleanup is incomplete, the dialog
shows the backup path and identifies what needs attention. Remove only items the dialog identifies
as created by this import and requiring manual removal. Leave articles listed under "Left in place
for inspection" in place while you investigate.

### Recovery: what "restore" means

Two operations change a Runway in bulk. They have different scopes:

| | Markdown import **Apply** | Snapshot **restore** (import) |
| --- | --- | --- |
| Rows | Appends missing rows to the chosen Runways only | Replaces **every** row of the whole database |
| Workspaces | Can create new workspaces (configuration) | Never creates, deletes or edits a workspace |
| Other workspaces' Runways | Untouched | Replaced with the snapshot's |
| Jira Desk metadata and dismissals | Untouched | Replaced with the snapshot's |
| YouTrack and Jira tickets and fields | Never written | Never written |
| Backup first | Yes | Yes |

**Undo a Markdown Apply** — restore first; deleting a workspace is a separate, optional step:

1. Import the backup named in the Apply's toast (`runway-backups/runway-before-import-…sqlite`)
   with **Settings → Advanced → Import Runway snapshot…**. This is local to this computer and
   returns **every** workspace's Runway, and Jira Desk metadata, to the moment before that Apply —
   including undoing anything changed since in any workspace. Read the **Local Runway changes may
   be lost** warning before confirming. The restore itself backs up the current state first.
2. Verify the Runways in the Runway view.
3. **Optional:** a workspace the Apply created is still there, because a restore never touches
   configuration. Delete it in **Manage workspaces** only if you also want to remove its
   configuration. Under per-workspace storage that deletes its configuration article from YouTrack
   for **every** computer and cannot be undone by a restore (see
   [Deleting a workspace](#deleting-a-workspace)). Do it only after step 2 succeeded.

For a single ticket, removing it by hand in the Runway view (**Remove**) is narrower than a
restore.

**Restore a snapshot** (moving to a new computer, or recovering a damaged database): import it as
above. Runway rows for a workspace that no longer exists in the configuration stay in the database
but are not shown (deleting a workspace never removes its Runway rows); workspaces are restored
separately, through their configuration.

**After "the result did not verify":** import the backup named in the message.

### Runway Affected host field identity (VERM-227)

`field-identity.json`, in the same user-data directory, is local to this computer. It records which
YouTrack field the Runway's **Affected host** column reads, for each YouTrack server, by the
field's prototype ID:

```json
{ "version": 1, "affectedHost": { "youtrack:https://yt.example.test": { "prototypeId": "91-7", "name": "Affected host" } } }
```

- **Contents.** Server keys (scheme, host, port and path only: any user name, password, query or
  fragment in a configured URL is dropped), prototype IDs and field names. No credential, token or
  ticket data. Mode `0600`.
- **Isolation.** One entry per server. Every workspace and credential on the same server shares
  it, because a prototype ID belongs to the server. Other servers' entries are never changed.
- **Writes.** An entry is written once, the first time a Runway read finds exactly one field named
  Affected host of the expected type, and is never replaced. The write goes to a temporary file in
  the same directory, which is flushed and then renamed over the old file.
- **Backups.** Neither the Runway backups (`runway-backups/`, database only) nor the snapshot
  export include it. It is covered only by whatever backs up the user-data directory as a whole
  (for example a home-directory backup). Losing it is harmless: the next Runway read pins again.
- **Failure handling.** If the file is missing, the next read pins again. If the file, or this
  server's entry, cannot be read or parsed, nothing is pinned or rewritten, and the column shows
  *Unavailable* with the reason. A ticket whose project lacks the pinned field is *Unavailable*.
  Edit host, or a newer field given the same name, is never shown in its place.

**Recovery.** Use this when the column shows *Unavailable: The saved Affected host field identity
could not be read*, or after the server's field was deliberately deleted and recreated:

1. Quit Vermilian.
2. Remove `field-identity.json` from the user-data directory.
3. Start Vermilian and open the Runway.

The column pins again by name and type. If two fields answer to the name, it stays *Unavailable*
until one is renamed on the server.

---

## Local storage policy and the state database (ADR-0014)

[ADR-0014](docs/adr/0014-local-storage-policy.md) is the policy for everything Vermilian keeps on
disk.

| Available now (v1.x) | Planned (not in any release yet) |
| --- | --- |
| The rules below; one process per data directory (VERM-174, once released); `runway-metadata.sqlite`, Runway snapshots and `runway-backups/`; workspace configuration in the shared YouTrack articles | `vermilian-state.sqlite` and `state-backups/` (VERM-175); the operation journal (VERM-176, VERM-244); Settings ▸ Health and Consistency; machine-local workspaces, workspace export and import, and Runway schema 3 in v2.0.0 (ADR-0015) |

### The rules (apply now)

- **Each computer has its own data directory** (**Settings → Advanced → Open config folder**).
  Fedora and macOS can run Vermilian at the same time, each on its own directory.
- **Never share a live data directory** between two processes or two computers, including over NFS,
  Samba or any shared filesystem.
- **Never sync live databases** (`runway-metadata.sqlite`, and later `vermilian-state.sqlite`, with
  their `-wal` and `-shm` files) with Syncthing, a cloud drive, bidirectional rsync or anything
  similar. Exclude the data directory from any such tool.
- **Finished files may be copied** by any means: a Runway snapshot export and a verified backup from
  `runway-backups/` (later also a workspace export, and a backup from `state-backups/` once it has
  its final name). A copy of a database taken while Vermilian is running is not a finished file.
- Only **one Vermilian process** runs per data directory (VERM-174, ADR-0014 §10, from the first
  release that includes it). Launching Vermilian again on the same directory, by any path to it
  (a symbolic link, a `..` or a different letter case included), shows and focuses the window that
  is already open, and the new process exits with code 0. That holds when both start at the same
  moment, while the first is still starting (its window is shown once it is ready) and when the
  first does not answer (the new launch gives up after 3 seconds and leaves it alone; it is never
  terminated or taken over). Separate data directories (`--user-data-dir`) still run side by side.
  A crashed or killed instance does not block the next launch, and there is no lock file to clean
  up. **It is not a lock between computers**: two computers must never share a data directory.
  - **How it works.** Ownership is an operating-system object released when the process ends,
    however it ends: an abstract Unix socket on Linux, an `O_EXLOCK` lock on
    `vermilian-owner.lock` in the data directory on macOS, a first-instance named pipe on Windows.
    It is keyed on the directory's file-system identity, never on a user name, environment
    variable or path. It is taken before anything else starts and held until the process exits.
    A launch that does not own the directory never opens it: its Chromium runs on a private
    scratch profile until it exits.
  - **Exit code 5: "Vermilian cannot start".** The data directory could not be resolved or
    identified, or ownership could not be established for a reason other than another running
    instance. Nothing was initialized. A `--user-data-dir` that cannot be used is such an error:
    Vermilian never falls back to the default profile (Chromium may create that directory,
    empty, before Vermilian starts; nothing is written into it). Check that the data directory is
    a local directory you can write to; a network file system is not supported.
  - **Never delete, replace or move `vermilian-owner.lock`** (macOS) while Vermilian may be running,
    and do not exclude it from a restore of the data directory by replacing the directory itself.
    Recovery, migration, backup cleanup and workspace import leave it in place.
  - **Limits.** On Linux, launches in separate network namespaces (some sandboxes) do not see each
    other's ownership. Another local user can occupy the Linux socket name or the Windows pipe
    name; Vermilian then refuses to start instead of starting twice.
  - The packaged SQLite self-test (`VERMILIAN_SQLITE_SELFTEST_OUT`, CI only) is deliberately
    exempt from the lock. It works only in a temporary directory of its own, opens no Vermilian
    database, creates no window, registers nothing, recovers no timer, reaches no tracker and exits
    once its result is written. Its result file is created exclusively before the test starts, in a
    directory that must resolve and lie outside the data directory, and is written only through
    that open file. An existing file (a hard or symbolic link included), an unresolvable
    directory or a swap detected during creation is refused with exit code 3, and nothing is
    overwritten. CI uses a new name for every run and rerun. Limitation: Node offers no
    `openat()`, so a directory swapped for a link at the moment of creation can still cause a new,
    empty file to be created elsewhere; it is detected, never written, and removed.
  - **Validation by platform.** The packaged app is tested end to end on Linux (isolated Xvfb). The
    ownership primitives are stress-tested natively on Linux x64 and arm64, macOS and Windows, in
    standalone Node and in Electron's own Node and libuv (`instance-lock.yml`,
    `sqlite-packaged-check.yml`). Native packaged acceptance on macOS is VERM-261; a packaged
    Windows test does not exist yet, so Windows enforcement rests on the runtime tests until a
    Windows platform acceptance.

### Moving data between computers

| What | How |
| --- | --- |
| Runway | **Export Runway snapshot…** on one computer, **Import Runway snapshot…** on the other ([Exporting a snapshot](#exporting-a-snapshot-verm-50), [Importing a snapshot](#importing-a-snapshot-verm-51)). Unchanged by ADR-0014. From v2.0.0 snapshots are Runway schema 3, which v1.x builds refuse (ADR-0015). |
| Workspace configuration | Today: the shared configuration articles ([Per-workspace configuration storage](#per-workspace-configuration-storage-verm-53)). After ADR-0015 migration (planned): **Export workspace…** and **Import workspace…** only. |
| Tracker data | Stays in YouTrack and Jira; each computer reads it through the APIs. |
| The state database (`vermilian-state.sqlite`, VERM-175) | **Never moved for normal use.** It holds this computer's diagnostics, its operation journal and workspace locks and, after ADR-0015 migration, its machine-local workspace configuration. |

### What exists now (VERM-175)

`vermilian-state.sqlite`, its backups, damage preservation, the fail-closed rules and the recovery
code path are in place. **The Settings ▸ Health and Consistency tab that presents the recovery
choices is not built yet** (VERM-177 onward); until it is, the recovery choices below exist only as
the main-process code path that tab will call (`state:*` IPC channels), exercised by the unit and
isolated e2e tests. If the state database is damaged before the tab exists, leave the files alone
and raise it; do not copy, rename or delete anything in the data directory to steer a recovery.

Files in the application data directory:

| Path | What it is |
| --- | --- |
| `vermilian-state.sqlite` (with `-wal`, `-shm`) | The live state database: WAL, `synchronous=FULL` |
| `vermilian-installation.json` | This computer's installation ID; never edit, copy or replace it |
| `vermilian-state-initialized.json` | Written once the database was first created: from then on a missing or empty database is lost data, never a new installation; never delete it |
| `state-backups/vermilian-state-<kind>-<UTC>.sqlite` | Published, verified backups |
| `state-damaged/<UTC>/` | Preserved damaged databases; kept until you decide to remove them |
| `state-restore/` | Private staged copies of a backup being previewed |

### Cross-computer disaster recovery (last resort)

Restoring a state database backup taken on **another** computer is disaster recovery only, for
example after a disk loss with no host backup. It is never the way to move workspaces between
computers; use workspace export and import for that.

It is done only through the recovery path (in **Settings ▸ Health and Consistency ▸ Restore** once
that tab exists; VERM-175, VERM-259), never by copying, renaming or moving files to steer which
backup is used:

1. Quit Vermilian on the computer being recovered, copy the other computer's verified backup file
   anywhere on it (not into the live data directory), and start Vermilian.
2. Choose **Restore** and **select that file explicitly**. Vermilian copies it to a private staging
   file and verifies the copy: `integrity_check`, schema compatibility, every table, and every
   journal row's checksum. Only a published Vermilian state backup is accepted; a copied live
   database file, or a backup that fails, is never offered.
3. Review the preview: source and destination installation IDs, backup time and schema, workspaces,
   credential references that do not resolve on this computer, and every unfinished operation.
   Operations from the other installation are marked **quarantined**: listed, never replayed.
4. Confirm. The confirmation must name exactly the previewed backup (its SHA-256), list exactly the
   restored workspaces, and acknowledge any unresolved credential reference and the quarantine;
   anything else changes nothing. Vermilian then backs up and verifies this computer's existing
   state first (a pre-recovery backup) or, if it is damaged, preserves it, and keeps every backup.
   The restore is refused while a held or uncertain timer worklog exists. A restore never reverses
   a worklog already sent to the tracker. **Not yet done automatically:** listing the worklogs
   submitted since the backup was taken (they are in the tracker, not on this computer); check them
   in the tracker before confirming.
5. Confirm each restored workspace's identity, and fix any credential reference Vermilian could not
   resolve on this computer, before using that workspace.
6. Reconcile each quarantined operation against the tracker by hand before starting any new
   operation that touches the same objects.

### State database backups

`vermilian-state.sqlite` holds this computer's Health and Consistency findings, the **operation
journal** (what Vermilian intended to change, and what it knows happened), the workspace locks and,
after ADR-0015 migration, the **machine-local workspace configuration**. The journal and the
workspace configuration cannot be rebuilt, so the database is backed up to `state-backups/`:

| Backup | When | Kept |
| --- | --- | --- |
| Daily | First start of the local day (about 2 s after the window opens) | 14 days |
| Boundary | Before the first and after the last remote write of a consequential operation, and every 25 steps or 60 s during a long one (VERM-176) | 14 days |
| Pre-migration | Before each schema migration | 90 days |
| Pre-recovery | Before any journal recovery action | 90 days |

A backup counts only once it is **durably published**: written with the online backup API to a
temporary file, `integrity_check` passes, the journal row counts match the live database, every
unfinished operation's rows (and, for a boundary backup, the operation's own rows) read back with
the live checksums, the workspace lock rows pass their checksums, the file is synced, it is
atomically renamed into place (never over another backup), and the directory is synced. On Windows
the directory cannot be synced, so a just-published backup may not survive a sudden power loss there
(VERM-169). A failure at any step removes what that publication wrote, and records the failure.

**The recovery points of an operation whose records must be preserved are never removed
automatically**, whatever their age, so disk use can grow. Preserved means unfinished, failed or
quarantined: final for execution, perhaps, but not resolved. For each such operation, the oldest
and the newest verified backups that hold it are kept; a newer copy never displaces an older one,
and backups between them may go. Retention decides this once, against every backup, before it
removes anything. Protection is read from the backups themselves, not only from the live database,
so it survives a restore and a restart: an operation preserved in a backup stays protected after
restoring an older database that no longer records it, until the live database records it as
resolved. A backup is a recovery point only if it passes the restore's own checks (a schema this
version can read, the full integrity check, every journal row's checksum). One that fails them
(damaged, unreadable, or written by a newer version) never counts as a recovery point, so it never
displaces a valid one, and is itself kept, because what it holds cannot be established; the backup
inventory lists it as *unverifiable*. Before removing anything, retention verifies the live
journal again (integrity check and every row's checksum), because a clean check at start-up says
nothing about it now. If that fails, nothing is removed or compacted, the maintenance report says
why, and the database is preserved and treated as damaged. Retention does not run at all while the
journal cannot be read. If the backup directory exists but cannot be read, Vermilian does not
treat a missing database as a first start: it reports that initialization cannot be established.
Completed operations are compacted to a summary row after 90 days; failed,
unresolved and quarantined operations are kept until resolved. If space runs out, consequential
operations refuse to start (nothing is written to a tracker) until you free space or resolve the
unfinished operations. Never delete protected backups by hand to make room.

**Measured cost (VERM-175, 2026-12-12):** a boundary backup of a 50 MB state database took
150 ms at the 95th percentile on tmpfs, but **4.9 s** on the FLDW's spinning `/home` disk (median
2.6 s, worst observed 35 s; about 2 s even for a 4 MB database), almost all of it the disk's
flushes. The flushes run off the main process's event loop, so the window stays responsive.
**Kevin accepted this cost on 2026-12-12** (it exceeds the 500 ms reporting threshold, which was met
by reporting it): durability is not reduced for speed. WAL with `synchronous=FULL`, verified
durable publication, the mandatory pre-operation boundary backups and the 25-step or 60-second
intermediate backups all stay, and an operation whose required backup fails does not start.
Consequential operations show progress while a boundary backup runs (VERM-176).

**Durable commits on macOS (VERM-265).** On macOS `fsync()` does not reach stable storage; only
`F_FULLFSYNC` does, and SQLite issues it only with `PRAGMA fullfsync` and `checkpoint_fullfsync` on.
Every writable connection to `vermilian-state.sqlite` and `runway-metadata.sqlite` therefore sets
`synchronous=FULL`, `fullfsync=ON` and `checkpoint_fullfsync=ON` on macOS, immediately after the
read-only header check and before any write, and reads them back (`sqliteDurability.ts`). If they
cannot be established the database is refused, not written: the state database is *unavailable*
with cause `durability-settings` (consequential operations refuse to start), and the Runway database
fails to open with a `durability-settings` error. Nothing in the data directory needs changing; the
settings are per connection. Linux and Windows keep their previous settings. Backup publication was
already flushed with `F_FULLFSYNC` (libuv implements `fsync` that way on Apple platforms).
Measured on an Apple M4 Max internal SSD (APFS, 2026-12-14): a journal step commit, median about
0.4 ms before and about 10 ms after (p95 about 14 ms); a 100-step operation about 1.2 s; the 50 MB
boundary backup unchanged (median about 110–125 ms, p95 under 150 ms). This is configuration and
regression evidence, not a power-loss test.

### Operation journal (VERM-176)

The **operation journal** in `vermilian-state.sqlite` is the one record of every consequential
operation (membership changes, coordinated imports, consequential configuration writes, repairs
and ADR-0015's coordinated local operations). No feature builds its own. Code:
`app/src/main/services/operationJournal.ts` (protocol) and `operationKinds.ts` (kinds).

**What an operation goes through:**

1. Its **intent** (every planned step, the base state it was planned from and the intended change)
   is committed with its **workspace locks**, then a **boundary backup** is durably published.
   Credentials are refused: an intent or recorded response that holds a token, password,
   authorization header, JWT or private key is not written (credential *references* are fine). If
   the boundary backup fails, the operation **does not start**: it is recorded `failed` with the
   note "not started", its locks are released and nothing is sent to the tracker. Recovery
   decisions use the machine-readable **`nothingSent`** field, never the note: it is true only for
   a `failed` operation none of whose steps was ever committed `applying` (a restored operation is
   never `failed`, so an early backup's untouched steps cannot make it true).
2. Before each remote call the step is committed `applying`; its outcome is committed as soon as
   it is known: `succeeded` or `rejected` from the tracker's own answer (a 4xx is a rejection),
   `uncertain` when the answer was lost (a 5xx, a dropped connection, a timeout).
3. Every **25 steps or 60 seconds**, another boundary backup. A failure there is recorded and the
   operation continues, because its intent is already protected.
4. At the end the status is decided **from the recorded answers only**: all succeeded →
   `completed`; a rejection and nothing uncertain → `failed`; anything uncertain →
   `applied-unverified` (locks kept). Then a final boundary backup; if it fails the outcome is still
   committed, the failure is reported (`lastFailure`) and the next backup carries it.

**At start-up** (after the window opens, before the daily backup) interrupted operations are
listed and settled **from their own records**, never by calling the tracker and never by replaying:

| Found | Becomes | Why |
| --- | --- | --- |
| `pending`, no step started | `failed` ("not started"), locks released | Nothing was sent |
| `applying`, every step answered `succeeded` | `completed` | The answers were recorded |
| `applying`, a rejection and nothing uncertain | `failed` | The rejection was recorded |
| `applying` with a step left `applying`, or steps never sent | `applied-unverified` (that step becomes `uncertain`) | The outcome is not fully recorded |
| Another installation's operation | untouched (already `quarantined` when the database opened) | Shown, never replayed |

A log line names them: `Interrupted operations: … Settled from their records: … Awaiting
reconciliation: …`.

**Reconciliation** (the owning feature observes the tracker; the journal classifies):

| Observed | Classification |
| --- | --- |
| The intended state | `state-verified`: the desired state is present; **not** proof this operation made it |
| The original state | `unresolved` (`original-state`): whether it ran is uncertain; never `failed`, never repeated |
| Neither | `unresolved` (`conflict`) |
| The tracker could not be read | `unresolved` (`unavailable`); can be reconciled again later |
| The effect cannot be recognized | `unresolved` (`unobservable`); also used without asking for an `unobservable` kind |

Reconciliation never yields `completed` or `failed`. `state-verified` releases the locks;
`unresolved` keeps them until Kevin resolves it.

**Nothing is replayed.** There is no way to resume an operation. A repeat is a new operation Kevin
starts, linked by `repeatOf`; it takes over the original's workspace locks (the workspace stays
locked). For a **non-idempotent** kind whose original outcome is uncertain (`applied-unverified`,
`unresolved`, `state-verified`, `quarantined`) the repeat is refused until he acknowledges that it
may duplicate the effect.

**Operation kinds** record whether a repeat is safe and how the effect is recognized:

| Kind | Idempotent | Effect recognized by |
| --- | --- | --- |
| `tracker.field-set` | yes | The field's value against the recorded base and intended values |
| `tracker.article-write` | yes | The article's content against the recorded base and intended content |
| `tracker.issue-create` | **no** | An issue carrying the operation's marker (its ID); none = original state |
| `tracker.comment-append` | **no** | A comment carrying the marker; comments can be edited or deleted by others |
| `tracker.worklog-add` | **no** | Work items with the marker, else count and total against the base; another person's time makes it a conflict |

Owners (VERM-137, VERM-146, VERM-152, VERM-244) register their own kinds with the same three facts.

**Lock and unfinished-operation state for callers:** `StateStore.lockState(workspace)` returns
`unlocked`, `locked` (with the operation) or **`unknown`**, never `unlocked` when the locks or
operation records cannot be read or verified; `unknown` is treated as locked. `unfinishedState()`
returns the unfinished operations or `unknown`. Both read a journal-damaged file independently
(read-only) when the file itself passes `quick_check`. The Runway edit rule is built on them.

**Boundary interval: measured and kept (2026-12-12).** On the FLDW's spinning `/home` disk, with a
4.3 MB state database (the expected size after compaction) and `synchronous=FULL`: a journal step
(two flushed commits, before and after the remote call) took **175 ms** median (p95 576 ms); a
boundary backup **1.4 s** median (p95 4.0 s, max 6.0 s); a 100-step operation 21–58 s, with six
boundary backups. At those medians a boundary backup is about 24% of a 25-step stretch before any
tracker time (with an assumed 200 ms per tracker call, not measured here, about 13%). The
approved **25 steps or 60 seconds** is kept: a longer interval would leave more outcomes to be
classified, not proven, after damage, and Kevin decided on 2026-12-12 not to trade durability for
speed. Evidence: `~/evidence/VERM-176/20261213T013409Z-bench/`. Re-measure with:

```bash
cd app
TMPDIR=/path/on/the/disk VERMILIAN_JOURNAL_BENCH=1 VERMILIAN_JOURNAL_BENCH_OUT=/tmp/journal-bench.json \
  pnpm vitest run src/main/services/operationJournal.bench.test.ts
```

**Recovery harness (AI-151).** `operationJournal.harness.test.ts` runs real operations against the
fake tracker and kills them at every fault point (before and after the pre-operation backup, between
steps, before and after the remote call, before and after the final commit), damages the live
database after remote submission and restores it from the boundary backup, reverts the remote
change as another actor would, and opens another installation's database. Every case asserts its
classification and that the tracker received no repeated write. It runs with `pnpm test`; to keep
its evidence:

```bash
cd app
VERMILIAN_JOURNAL_EVIDENCE_DIR=~/evidence/<ISSUE>/$(date -u +%Y%m%dT%H%M%SZ) \
  pnpm vitest run src/main/services/operationJournal.harness.test.ts
```

A failing case exits non-zero and writes its case, expected, observed and the journal's records to
that directory (or to a temporary directory it names). The "killed" process is simulated in one
Node process: the store is abandoned without closing, and a new store opens the same files, as the
next start would.

**Not provided:** atomicity of remote writes, and any lock between computers. Locks are local to
this installation.

### Coordinated local operations (VERM-244)

An operation that changes more than one local store (the state database, the Runway database, a
preferences file) cannot be one transaction. ADR-0015 D13 makes it **recoverable** instead. Code:
`app/src/main/services/coordinatedOperation.ts`. The kinds are `local.workspace-migration`,
`local.workspace-import`, `local.workspace-delete`, `local.membership-change` and
`local.import-association` (`operationKinds.ts`, `coordinated: true`). The consumers (migration,
import, deletion, membership, VERM-133) build on it, and the recovery controls (VERM-179) present
its `inspect()` result.

**What is recorded before anything changes** (one state-database transaction): the intent, every
affected workspace's **lock**, and for every item the operation may change its **before-image**
(NULL when absent) and **after-image**, each with its SHA-256, in `operation_image`. Then a
verified Runway backup (`runway-backups/runway-operation-<operation>-<UTC>.sqlite`, recorded in
`operation_backup`; named unlike the pre-import backups, so their retention never removes it) and
the journal's boundary backup. If any of that fails, nothing starts.

**Each step leaves its own evidence:** a state step commits its rows and its step status together;
a Runway step commits its rows and an `operation_step_marker` row together (Runway schema v3); a
preference step is one atomic file replacement, proved by the file holding the after-image.

**After an interruption** the start-up settling (above) leaves a coordinated operation with any
step applied as `applied-unverified`, its locks kept; tracker reconciliation refuses it. Kevin
decides, from `inspect()`:

| Action | Offered only when | Does |
| --- | --- | --- |
| Complete | images verify; every store and every step's evidence can be read; the staged input (if any) still has its SHA-256; no item holds a value the operation neither started from nor wrote | moves every item still at its before-image to its after-image |
| Discard | the same, without the staged input | moves every item still at its after-image back to its before-image (absent items removed); the operation becomes `failed` ("discarded") |
| Leave unresolved | always | `unresolved`, locks kept, a `coordinated-operation` finding recorded |

Discard reads only the recorded before-images, never a backup, so a backup that fails verification
is never restored. An item changed by something else is a **conflict**: neither action is offered,
and an action that meets one stops before changing that step. Complete and Discard are recorded as
a **recovery action** before any step runs; each recovery step's evidence is keyed by operation,
action and step. An interrupted action is shown again with its progress; continuing it runs only
the steps without evidence, and switching to the other action marks it `superseded`.

**Safeguards** (Kevin's corrections, 2026-12-14):

- **One recovery at a time.** Complete, Discard and Leave unresolved are serialized per state
  database, from their first read to their last write. Before every step and before finishing, an
  action checks that it is still the running one; a superseded action writes nothing more and never
  releases a lock.
- **Data, not records.** A step recorded as applied, or with its Runway marker, counts only when
  its items actually hold the target image. Before the locks are released, every item in every store
  is checked at its target image; any difference leaves the operation unfinished and locked, as a
  conflict.
- **An error is not a rollback.** When a store reports an error, the step's own evidence decides:
  `rejected` only when it shows nothing applied; otherwise `uncertain`, with `observedWrite` saying
  whether the write is visible. A visible write is not proof of durable completion, so even when it
  was the last or only step the operation stays `applied-unverified` with its locks kept, also
  after a restart and the start-up settling. Nothing is retried.
- **Complete images.** The intent records a checksummed manifest of every item and the image
  count. A missing, extra or mismatched image record means Complete and Discard are not offered.
- **Not usable yet.** `begin` refuses until the application write gate enforces workspace locks
  on every local write path (VERM-247 sets `writeGateEnforced`). Recovering an operation that is
  already recorded is never gated.

**Schema versions.** These records raised `vermilian-state.sqlite` to schema **v2** (v3 since VERM-245) and
`runway-metadata.sqlite` to schema **v3**. Each migrates on first open after a verified
pre-migration copy (`state-backups/…pre-migration…`, `runway-backups/runway-pre-v3-migration-…`).
An older Vermilian then refuses both files as newer schemas instead of writing to them (ADR-0015
R-a): rolling back past this version needs the pre-migration copies, never a downgrade in place.
Runway snapshots from v1 and v2 builds still import (upgraded in the staged copy); a snapshot's step
markers are never imported.

**Harness (AI-151):** `pnpm vitest run src/main/services/coordinatedOperation.harness.test.ts`,
with `VERMILIAN_COORD_EVIDENCE_DIR` set to keep the summary. It kills the operation at every step
and every recovery step (Complete interrupted then Discard, and the reverse) and checks that every
store ends at the before- or after-image with no duplicate rows.

### Machine-local workspace store (VERM-245)

ADR-0015 D2–D4: workspace configuration moves into `vermilian-state.sqlite`, schema **v3**. Code:
`app/src/main/services/workspaceStore.ts`. The app reads it only on a machine-local computer
(VERM-246, below); the write paths and lock checks are VERM-247, and the migration from YouTrack
articles comes later.

- **`workspace`**: one row per workspace. `document` is the validated `WorkspaceDocument` JSON
  (unknown fields kept) without its dismissals. `revision` starts at 1 and rises by one with every
  change to the document, its state or its dismissals. `state` is `ready`, `importing`,
  `migrating` or `quarantined`, and `origin_operation_id` names the operation that last wrote the
  row.
- **`workspace_dismissal`**: the YouTrack "Not this week" dismissals, one row per issue.
- **`quarantined_workspace`**: documents that fail validation, with their errors, kept for repair or
  import. Secret-shaped values are replaced by `[redacted]` before they are stored, so a secret never
  reaches the state database or its backups.
- **IDs are kept as they are.** New workspaces get `ws-` and 12 hex digits; older `workspace-default`
  and `workspace-<ms>` IDs stay, since Runway rows, filters and sorts are keyed by them. The table
  refuses anything else.
- **Validation:** every write and every read goes through `workspaceSchema.ts`. A stored row that no
  longer validates is reported as invalid, never used.
- **Membership is non-exclusive:** a project may belong to any number of workspaces on the same
  tracker kind and server. Its identity is (tracker kind, normalised server or site URL, project ID);
  names never match.
- **Migration:** v2 opens as v3, and v3 as v4 (the `compatibility` row, VERM-249), each after a
  verified pre-migration backup. An older build refuses the newer file.
- **Salvage of a damaged database** puts each workspace row through the same `workspaceSchema.ts`
  validation and secret detection as the store. A row whose document, with its dismissals, is valid
  is written exactly as it was: ID, revision, state and unknown fields. Any other readable row goes
  to `quarantined_workspace` with its errors and its dismissals inside it, with secret-shaped values
  redacted, and is never activated. Existing quarantine records are sanitised again. A payload that
  cannot be shown to be free of secrets is left out, with the reason recorded and no part of the
  payload kept. Text that is not JSON and names a credential is always left out. Dismissals with no
  readable workspace row are reported as orphaned. They are never attached to another workspace,
  and they remain in the preserved copy.
- **The salvage report accounts for every expected table.** The source's schema version
  (`user_version`) decides which tables are expected. Each table is reported as `read`, `empty`,
  `partial`, `unreadable`, `missing`, or `not-in-schema` (when an older schema never had it), with
  counts of recovered, quarantined, rejected and unreadable records. A count that cannot be
  established is `unknown`, never 0. A missing or unreadable expected table, a partial table, a
  quarantined or omitted record, or an orphan makes the salvage **incomplete**. `incompleteReasons`
  says why, without record contents. A replacement database that passes its integrity check is not
  by itself a complete recovery.

Harness (AI-151): `pnpm vitest run src/main/services/workspaceStore.test.ts`, with
`VERMILIAN_WS_EVIDENCE_DIR` set to keep the summary.

### Damaged state database

**Detected at start-up:** a damaged header, a failed `quick_check`, a missing journal table, or a
journal row that fails its checksum; or an empty (zero-byte) database on a computer where it was
created before. **Detected later:** a journal record that fails its checksum, or SQLite reporting
corruption, while Vermilian runs; the store then turns damaged at once, whatever start-up found.

**Not damage:**

- **A database written by a newer version of Vermilian** is incompatible. It is refused and left
  untouched with its `-wal` and `-shm` files, never copied, and never replaced or changed by
  restore, salvage or start new. Open it with the newer version.
- **A missing database on a computer where it was created before** is lost data, not a new
  installation. Nothing is recreated; restoring a backup or starting a new database is your
  decision. Only a first start (or a first start that was interrupted before the database was
  committed) creates one.

**Symptoms:** membership changes, coordinated imports, consequential configuration writes and
repairs refuse to start, saying the state database is damaged and nothing was changed. Reading
continues. **Local edits to a workspace may also be refused** (`state-unavailable`): its Runway
rows, sections and notes, its board settings and dismissals, and its own settings (default assignee,
sorts, host filter, OpenBao connection). Since VERM-247 the application write gate enforces this
for every local write path. An edit is allowed only when Vermilian can establish, without relying
on the damaged journal, that the workspace is not locked. Settings that belong to no workspace
still save, and repairing a damaged settings file is never refused. It
reads the lock table on its own when only journal rows are damaged and the file itself passes
`quick_check`; otherwise, or when a lock record is unreadable or damaged, every workspace counts as
locked. Workspace locks are never bypassed; do not try to work around a refusal.

Vermilian has already copied the damaged file, with its `-wal` and `-shm` files, to
`state-damaged/<UTC>/` (once: a damaged file left in place is not copied again at every start). It
never deletes, recreates or overwrites the live file by itself. The recovery choices (each
confirmed, and the damaged copy kept in every case):

1. **Restore a verified backup**, selected explicitly after its preview lists the operations it
   holds. This computer's operations that were *pending* or *applying* come back as *applied,
   unverified* and are reconciled against the tracker (VERM-176): *state verified*, or *unresolved*
   with a reason (*original state*, *conflict*, *unavailable*, *unobservable*). Seeing the original
   state does **not** prove the change never ran, so nothing is retried automatically.
2. **Salvage** journal rows that still read back with a valid checksum into a new database; every
   other row is counted as rejected. The result says whether the salvage was **complete**, and
   lists the tables that could not be read at all and the operations whose own record was lost
   though their steps, events or locks remain. Diagnostic data is rebuilt by running the checks
   again.
3. **Start a new database**, only after confirming that unresolved records may be lost.

Recovery runs one at a time: while a restore, salvage or start new runs, nothing else writes to the
state database, backs it up, applies retention or starts another recovery, and Runway edits are
refused. A restore re-checks everything its confirmation covered just before replacing the
database; if the workspaces, credential problems, unfinished operations or this computer's state
changed since the preview, the confirmation is void and the backup must be previewed again. A
restore is also refused while a check it needs does not exist (a backup holding data no check
covers yet is refused, never restored unchecked). A recovery reports success only once the new
database is in place, durably (the directory synced where the platform allows; a failed sync is an
error, not ignored), reopened, and verified as at start-up. If a step after the replacement fails,
the error says what state the database is in now and where the preserved copy or pre-recovery
backup is.

**Verify:** the state database reports *ready*, an operation that needs the journal starts again,
and a Runway edit succeeds. Keep `state-damaged/` until you decide to remove it; nothing removes it
automatically.

**If the database is missing but backups exist** (for example the file was deleted), Vermilian does
not silently create a new one: the journal stays refused until you restore a backup or confirm
starting a new database.

### Machine-local reads (VERM-246)

ADR-0015 I3a. A computer is **machine-local** when `workspace-storage.json` reads
`{"schema": 2, "mode": "machine-local", "operationId": …}` (ADR-0015 D8). Only the migration
writes that file (not yet built), so no computer is machine-local today. On such a computer:

- **Every workspace read comes from `vermilian-state.sqlite`**: the rail and workspace switcher,
  Settings, board settings, dismissals and the master-plan pointer
  (`app/src/main/services/machineLocalWorkspaces.ts`). No configuration article is read: not
  `_vermilian-config`, the workspace articles, the storage marker, the Jira overlay or the
  migration sources (D12). Tracker data and the master-plan article itself are still read from
  the tracker.
- **Hidden states are never listed or activated.** Only `ready` rows appear; `importing`,
  `migrating` and `quarantined` rows do not, and a `ready` row that no longer validates is
  reported, never used. An unreadable state database is a failed listing, never an empty one.
- **Writes go to the state database too (VERM-247).** Board settings, dismissals, workspace edits
  and new workspaces are each one transaction that increments the workspace's `revision`, merged
  into what the store holds now (a conflicting change is refused). A layout save that changes
  several workspaces is one transaction: all or nothing. **Deleting a workspace is refused**
  ("…not available in this build yet. Nothing was deleted.") because it is a coordinated
  operation (ADR-0015 D13), which comes later. No article is ever written. Per-workspace storage
  activation, the return to legacy storage, the migration preview and the legacy Jira profile
  save refuse.
- **Settings ▸ Workspace storage** shows "Workspaces stored on this computer". Storage status is
  answered from this computer alone; the marker is not read.
- **v1.9.0 and older** read the schema-2 file as damaged, which refuses every configuration write,
  so an older build cannot write the articles behind a migrated computer's back.
- **Testing:** e2e forces the mode with `VERMILIAN_E2E_WORKSPACE_STORAGE=machine-local` and seeds
  workspaces with `VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES`. The fake YouTrack logs every
  configuration-article read (`debugGetConfigArticleReads`); `e2e/machine-local-reads.spec.ts`
  asserts the log stays empty, with a legacy-mode positive control.

### The application write gate and workspace locks (VERM-247)

ADR-0015 D6 and §3 step 3; ADR-0014 §5. Code: `app/src/main/services/applicationWriteGate.ts`.
Every local write passes one in-process gate, which extends the Runway write gate (VERM-82):

- **One at a time, in arrival order.** The workspace store, Runway rows, sections and notes, the
  Runway snapshot import, Markdown Apply and `app-config.json` saves all queue in it. A write that
  arrives while another holds it waits, typically well under a second.
- **Lock check inside the gate, immediately before the write.** A write to a workspace that holds a
  `workspace_lock` is refused with `workspace-locked` and a message naming the unfinished operation
  ("…locked by unfinished operation `<id>`… Nothing was changed."). Workspace-store writes check
  the lock again inside their own transaction.
- **Scope.** Runway writes name their workspace. The snapshot import and Markdown Apply name none,
  so any lock anywhere refuses them. A settings save is checked only for the workspaces whose own
  entries it changes. Application-wide settings are not checked.
- **Fail closed.** No state database, an unreadable or damaged lock record, or a state recovery in
  progress means the lock cannot be established: the write is refused with `state-unavailable`.
  A lock is never bypassed because the journal is damaged.
- **Not gated on locks:** settings-file recovery, the start-up settings backup copy, and the
  snapshot-import preview (they take their turn but change no workspace). The operation that owns
  a lock writes its own workspace.
- **What to do:** a `workspace-locked` refusal means a coordinated operation is unfinished. Resolve
  it in the recovery dialog (Complete, Discard or Leave unresolved); do not edit the database.
- **Database recovery holds the gate.** Restore, Salvage and Start new take the gate exclusively
  before the state database's own queue, and hold both through replacement, reopening and
  verification. A write requested meanwhile waits and then repeats its lock check against the
  replaced database; a recovery requested meanwhile re-checks its confirmation and is refused as
  stale (`stale-preview`, `not-damaged`) if what it confirmed changed.
- **Acquisition order:** the gate first, then the state database queue, never the reverse. A
  recovery requested from inside a write or the database queue is refused (`recovery-nested`),
  never nested. Coordinated operations (I4b) take the gate the same way.
- **Ownership ends with the turn.** A delayed callback left behind by a finished write (a timer,
  an un-awaited promise) holds no gate ownership: its write queues for a new turn and repeats
  every lock check. Awaited nested writes run inside their turn and still check their own locks.
- **Settings repair and I4b.** Settings-file repair still takes the gate exclusively while lock
  information is unavailable. I4b must not let a restored older settings file complete or
  discard an interrupted operation on its markers alone: the actual preference images are
  revalidated first, and a conflicting image keeps its locks and is reported for resolution.

### Moving workspaces to this computer: apply and recovery (VERM-252)

ADR-0015 D8 step 5 and D13. Code: `app/src/main/services/workspaceMigrationApply.ts`. The move is
the coordinated operation `local.workspace-migration`, applied from the verified migration source
the preview saved (VERM-251), inside the application write gate's exclusive turn:

1. Intent, before-images ("absent from this computer"), after-images and one `workspace_lock` per
   selected workspace, then the boundary backup. Nothing starts unless these verify. A selected
   workspace already in the state database is refused.
2. **Rows:** the selected workspaces are written `migrating` (hidden, locked).
3. **Verification:** every row is read back and compared with the source's document.
4. **Commit point:** `workspace-storage.json` is replaced atomically (0600) with schema 2,
   `machine-local`, `minimum_build` and the `operationId`.
5. **Finish:** one state transaction flips the rows to `ready`, quarantines invalid documents
   (source `migration`), raises the database's minimum build, marks the operation `completed` and
   releases the locks.

Apply also refuses, changing nothing, when the preflight fails again, the source does not verify
or belongs to another installation, or `workspace-storage.json` or `active-workspace.json`
changed since the preview (preview again).

**After an interruption** the next start checks the move before any workspace is shown, and a
banner above every view says what it found:

| Where it stopped | What the computer is in | What is offered |
|---|---|---|
| Before the commit point (the storage file does not name the move) | Its old mode; moved rows hidden and locked | Complete (only steps without evidence; rows verified before the commit point), Discard (rows removed; storage file untouched), Leave unresolved |
| After it, every step evidenced and the rows verify | Machine-local | Nothing to decide: verified and finished, reported once ("nothing was applied again") |
| After it, verification fails | Machine-local; moved workspaces hidden and locked, so configuration writes are refused | Leave unresolved only; Discard is never offered after the commit point (the way back is *Restore to before migration*, below) |

Complete is offered only when the source's seal still matches the one recorded, the images verify
and no item holds a value the move did not write or start from. **Before the commit point,
Complete also checks the move's preflight again**, read at that moment inside the write gate's
exclusive turn: no running timer (the window's timer protection or `timer-state.json`), no held
or uncertain worklog, no other unfinished operation (the move's own is not counted), a readable
`workspace-storage.json` identical to the copy in the migration source, and an active workspace
that the move brings (otherwise: switch back to the one it names). A refusal is shown in the
banner with its reason; nothing crosses the commit point, and the journal, locks, source and
rows stay as they are. Discard and Leave unresolved keep their own evidence rules. A move already
past the commit point is only verified and finished, so these checks do not apply to it. Kevin's Complete or Discard is
recorded before it runs and is itself recoverable (VERM-244). The decision reads the actual
`workspace-storage.json` and rows, never markers alone; a conflicting value keeps the locks and is
shown. `app-config.json` (preferences) is not touched by the move.

`local.workspace-migration` is *owner-finished*: an interrupted move whose steps are all recorded
as applied is settled `applied-unverified`, not `completed`, so its final transaction is never
skipped. **What to do:** follow the banner; never edit `workspace-storage.json` or the state
database by hand. A move left unresolved is shown again at every start and recorded as a
`coordinated-operation` finding.

### Restore to before migration (VERM-253)

ADR-0015 D10 item 2. Code: `app/src/main/services/migrationRestore.ts`. **Settings ▸ Workspace
storage ▸ Restore to before migration…** (shown once this computer keeps its own workspaces) undoes
the move from its own migration source.

- **Which source.** The one the move recorded: `workspace-storage.json` names the operation, the
  operation's record names the source and its seal. The source must still match that seal and verify
  in full, the legacy cache (`workspace-config.json`) or its recorded absence included.
- **Refused, changing nothing,** while a timer runs, a worklog is held or uncertain, another
  operation is unfinished, or the evidence does not verify. The move itself left unresolved after
  its commit point does not block it: this is the way back. A damaged state database does
  (*Damaged state database* above comes first), because it holds the record of the move.
- **When it runs.** The confirmation only records the request. Vermilian closes, asking about
  unsaved edits as usual, and the next start carries it out before it opens any store or window. If
  Vermilian does not open again by itself, start it. Until then a banner offers **Cancel the
  restore**.
- **What the start does,** in order:
  1. checks everything again;
  2. copies the current files, SQLite `-wal` and `-journal` included, to
     `pre-migration-restore/displaced-<UTC>-<id>/` with a SHA-256 manifest (`displaced.json`);
  3. replaces, each by a rename and each read back: `workspace-config.json`,
     `active-workspace.json`, `app-config.json`, `runway-metadata.sqlite`, `vermilian-state.sqlite`,
     and last `workspace-storage.json`. A file recorded as absent is removed.
- **The legacy cache.** `workspace-storage.json` is what makes this computer read legacy storage, so
  it is replaced only after the restored cache, or its absence, has verified. A cache an older build
  rewrote after the move is never put into use. It stays in the displaced directory as evidence.
- **Credential settings.** Restoring `app-config.json` may bring back earlier credential-source
  settings (a command, a file, an OpenBao path). The credential stores themselves are not changed.
- **What does not change.** Worklogs, comments and fields already sent to a tracker; credential stores;
  `migration-sources/`; every backup directory. The restored Runway database keeps the schema it had
  just before the move, so a build that refused it then still does: this is not a rollback to an
  older build (*Rollback compatibility* below).

| The next start says | Meaning |
| --- | --- |
| restored | Every file verified against the source. The displaced directory is named |
| did not run | A check failed; nothing was replaced. The reason is shown |
| put back | It stopped part-way, and the displaced files were put back and verified |
| *Vermilian cannot start* (exit code 4) | Part-way, and neither side could be verified. Nothing was opened |

**After a crash** the next start carries on from the files themselves, or puts the displaced files
back if the restore may no longer go ahead (for example, a worklog is now held).

**"Vermilian cannot start".** Do not start an older build. The message names what failed; clear it
(a full disk, a permission) and start Vermilian again: it retries. If a file in the source or in the
displaced directory is damaged, copy the whole data directory aside, put back that one file from the
backup of the computer, and start again. Never edit or delete `pre-migration-restore/request.json`:
without it a half-replaced profile would be opened.

The displaced directories are never removed automatically, and hold everything the replaced files
did. Remove one by hand, with Vermilian closed, once it is no longer needed.

**Rehearsal on a copy of real data (human gate, Kevin).** `app/scripts/rehearse-migration-restore.sh`
opens no window and starts no Vermilian. Linux only, for the network isolation.

```bash
bash app/scripts/rehearse-migration-restore.sh copy --from <data dir> --to <new dir>   # with Vermilian quit
bash app/scripts/rehearse-migration-restore.sh run --copy <new dir>
rm -rf -- <new dir>                                                                    # afterwards
```

- **The copy is private.** The credential stores are not copied. The copied settings and database
  files may still hold sensitive information: names, addresses, notes, credential commands and paths.
- **Owner-only from creation:** the copy, temporary directories, log and evidence (directories 0700,
  files 0600).
- **Nothing is contacted and no credential source runs.** The rehearsal runs with an empty
  environment under Node's permission model: no command can start, and Node's file calls cannot
  leave the copy and the evidence. Connections are refused, and there is no network in its
  namespace. It proves these limits before using any data, records them in `isolation.json`, and
  stops if one does not hold.
- **Pass:** `REHEARSAL PASSED` with the commit, and exit 0. Three runs, uninterrupted and killed at
  two points: every file is byte-identical to the source, and both databases hold the same rows as
  before the move. The copy is compared with the profile byte for byte first.
- **Evidence** in `~/evidence/VERM-253/<UTC>-rehearsal/` holds the commit, file names, row counts and
  results: no content and no checksums. If a run fails, the reason is in `<new dir>/private.log`,
  which may quote real data: do not share it.
- **Cleanup.** Everything made from the profile is inside `<new dir>`, after an interrupted run too.
  The script prints the exact command.
- **Not proved:** the configuration articles are generated, one per workspace ID in the copy. This
  tests local migration and recovery, not migration of the actual remote articles. Disk flushes
  (fsync) are skipped, so a power loss is not rehearsed.

## Machine-local workspaces and v2.0.0 (ADR-0015) — planned, not yet available

**No released version has this.** [ADR-0015](docs/adr/0015-machine-local-workspaces.md) is accepted
and is delivered by the children of VERM-234; this section records the operating rules that the
builds will follow, so the gates are known in advance. Until a computer migrates, the article-based
sections below apply unchanged.

- **What changes.** Workspace configuration moves from YouTrack articles into the local state
  database (`vermilian-state.sqlite`) and moves between computers only by explicit **Export
  workspace…** and **Import workspace…**. Tracker data (issues, Focus fields, the master-plan
  article) stays in the tracker.
- **Versions.** The target is **v2.0.0**. Personal previews are numbered `2.0.0-preview.N`. The
  signed `v2.0.0` tag and the public release are Kevin's, under VERM-198.
- **One computer at a time.** Until every computer has migrated, only one computer edits shared
  workspace configuration. A computer that has migrated no longer reads or writes the articles.
- **Before a computer migrates (Kevin):** retire incompatible older builds from normal launcher and
  rollback paths using the prepared procedure (the builds are moved, with their checksums, to an
  archive directory; nothing is deleted; *Rollback compatibility, build inventory and retirement
  (VERM-250)* below); install the preview; confirm no timer is running and no
  held or uncertain worklog exists.
- **Migrating (Kevin approves the preview):** **Workspace storage ▸ Move workspaces to this
  computer** takes a verified backup of every article and local file (the *migration source*),
  shows every workspace with its reason for selection, credential status and local data, and
  changes nothing until approved. If the active workspace is invalid, migration stops before any
  write.
- **Interrupted operations** (migration, import, deletion, multi-workspace moves): affected
  workspaces stay locked until Kevin chooses **Complete**, **Discard** or **Leave unresolved** in the
  recovery dialog. Nothing is replayed automatically.
- **Restore to before migration** uses the migration source and refuses while held or uncertain
  worklogs exist. **Restoring local data never reverses a worklog already sent to YouTrack or
  Jira**; a data-restoring rollback first lists worklogs submitted since the backup for Kevin to
  confirm.
- **Older builds after migration** refuse configuration and Runway writes without changing the
  files, but can still log time to the tracker. Keep them out of launchers. Details, the minimum
  build and the direct-launch harness: *Minimum build and older builds (VERM-249)* below.
- **Retiring the shared configuration** (final archive export and the storage marker raised to
  schema 3) happens only after every computer has migrated, under Kevin's separate authorization.
  No workspace article is deleted or rewritten.

### Minimum build and older builds (VERM-249)

ADR-0015 D10, decisions R-a and R-f. Code: `DATA_BUILD` in `app/src/shared/storageActivation.ts`,
the `compatibility` table in `app/src/main/services/stateDb.ts` (state schema 4).

- **Minimum build.** Each build has a data build number, `DATA_BUILD`: 1 for the first
  machine-local builds. Builds from before machine-local workspaces have none and count as 0. The
  migration's commit point writes `workspace-storage.json` as schema 2, `mode: machine-local`,
  with `minimum_build`, and records the same number in the state database's `compatibility` row.
  `DATA_BUILD` is raised only when data a build writes would be mishandled by a build below it.
- **A newer minimum is refused untouched.** A build whose `DATA_BUILD` is lower refuses the data,
  like a newer schema:
  - `workspace-storage.json` with a higher, missing or invalid `minimum_build` stays machine-local
    but refused. Nothing is read or written, no article or marker is read, and the file is never
    reset or read as legacy storage. Settings says why.
  - The state database is `unavailable`, cause `newer-build`, and counts as incompatible, so
    Restore, Salvage and Start new refuse to replace it.
  - **Checked before any read-write connection.** Like the newer-schema check, the minimum is read
    before the database is opened for writing, from a private copy of the file with its `-wal` and
    `-journal` (never `-shm`). A minimum held only in an uncheckpointed WAL therefore counts, and an
    incompatible database is never checkpointed, truncated, migrated or repaired: its file and side
    files stay byte-identical, and not even a `-shm` is created. The newer-schema check reads a
    non-empty WAL the same way.
- **An unknown minimum fails closed.** From schema 4 the `compatibility` row is required: creating
  the database and the v3 to v4 migration write the baseline, 1. Schemas 1 to 3 predate the row and
  stay compatible. A schema-4 database whose row is missing, invalid or unreadable:
  - is `damaged`, cause `minimum-build-unknown`. It is preserved (a copy), never opened for
    writing, and the Runway edit rule fails closed as for any damaged journal. If `quick_check`
    also fails, the cause stays `integrity`;
  - is replaced by no recovery. Restore, Salvage and Start new all refuse (`compatibility-unknown`)
    and leave it in place. Replacing it is the separate, authorized rollback (R2, VERM-250); there
    is no override in the application.
- **Recovery never lowers the minimum.** The computer's minimum is the highest of the database's
  own row and `workspace-storage.json`'s `minimum_build` (a computer that never migrated has at
  most the baseline). `DATA_BUILD` is never substituted for an unreadable record.
  - A machine-local `workspace-storage.json` with a missing or invalid `minimum_build` stops every
    recovery (`compatibility-unknown`); a higher one stops it as incompatible.
  - Restore refuses a backup recorded for a newer build, a backup whose row cannot be read, and a
    backup requiring less than this computer (`would-lower-minimum` at apply).
  - Salvage refuses a schema-4 source whose row cannot be read, and gives the salvaged database the
    computer's minimum. Start new records the computer's minimum, never only the baseline.
  - At the point of replacement, under the application write gate and the recovery exclusion
    (VERM-247), the computer's minimum and the replacement's are established again. A change since
    the preview or confirmation stops the replacement and removes the temporary file; the live
    database is left as it was.
- **Older builds on migrated data** (tested on the released v1.9.0 and v1.8.2):
  - `workspace-storage.json` schema 2 reads as corrupt to them. Activation and the return to
    legacy storage are refused, and their shared-configuration write is refused by their storage
    guard (`storage-blocked`).
  - `runway-metadata.sqlite` at schema 3 is refused as a newer schema. Their state database
    support predates schema 4, or is absent.
  - None of the protected files is reset, deleted, replaced, repaired or reverted to writable
    legacy storage, and both databases' logical contents are unchanged. An uncheckpointed WAL in
    the state database is left as it was: these builds never open that file.
  - **They open the Runway file read-write before reading its schema.** The Runway database uses
    SQLite's rollback journal, so this changes nothing on real data. Forced into WAL mode in a test,
    v1.9.0 checkpointed the WAL into the file and deleted it, with the logical contents unchanged
    (evidence: `~/evidence/VERM-249/20261215T132407Z-forced-runway-wal-finding/`). Do not put the
    Runway database into WAL mode while released older builds can still be launched.
- **What the guards do not stop:**
  - **Tracker writes.** An older build still logs time (worklogs) to YouTrack or Jira, changes
    issue fields (Focus and Why now included) and posts comments. Schema guards protect local data
    only.
  - **Re-sent held time.** Builds from before VERM-206/207 re-send held time on their own.
  - **Its own local cache.** A layout edit in an older build reports success and rewrites that
    build's legacy cache, `workspace-config.json`, even though the shared-article write is refused.
    A machine-local build never reads that file. After a return to legacy storage, the file is
    read only as an offline fallback once the article cannot be loaded.

  Keep older builds out of every launcher (R2's retirement procedure).
- **Direct-launch harness** (`pnpm test:older-builds`, from `app/`, Linux x64 only):
  1. `e2e-older-builds/fetch-older-builds.sh` downloads each release's x64 AppImage and
     `checksums.txt` from GitHub into `~/.cache/vermilian-older-builds/<version>/`, verifies the
     checksum and extracts it. It never touches `~/Applications`.
  2. The suite runs in the e2e suite's private Xvfb display, with isolated profiles and the fake
     tracker. v1.9.0 writes its own data, this build migrates a copy, and each older build
     (`VERMILIAN_OLDER_BUILDS`, default `1.9.0 1.8.2`) is launched on its own copy and asked to make
     configuration and Runway writes.
     Each older build runs twice: once on checkpointed data, once with a change held only in the
     state database's uncheckpointed WAL.
  3. **Pass:** every write is refused with its explicit compatibility refusal; the build is still
     running and responsive, with no renderer crash or uncaught error; and
     `e2e-older-builds/dataIntegrity.ts` finds no modification. It compares:
     - every protected file (`workspace-storage.json`, both databases, their `-wal` and
       `-journal`, and the files in `state-backups/`, `state-damaged/` and `runway-backups/`) by
       SHA-256, size and inode, so a creation, deletion or byte-identical replacement shows;
     - both databases' logical contents (header, schema and every row), read from private copies.

     `-shm` files are reported separately, as transient: SQLite rebuilds them from the WAL, so
     their creation alone is not a change. The check never opens the databases themselves, and
     each snapshot verifies that it changed nothing it examined. Negative controls on the same
     migrated data show it detects a WAL-only change and a logical change; synthetic ones
     (`harness-tests/olderBuildIntegrity.test.ts`, run by `pnpm test`) cover a changed WAL, a
     byte-identical replacement, a deleted WAL, a created journal and a `-shm` alone.
     **Failure:** a non-zero exit.
  4. Evidence is always kept, pass or fail, in `~/evidence/VERM-249/<UTC>/`
     (`VERMILIAN_OLDER_BUILDS_EVIDENCE` overrides it).

  It is not part of CI, because it downloads release artifacts.

## Per-workspace configuration storage (VERM-53)

> **v1.x.** From v2.0.0 a computer that has migrated uses machine-local workspaces instead (see
> *Machine-local workspaces and v2.0.0* above). This section still applies to every computer until
> it migrates.

Vermilian keeps workspace configuration in one of two places:

- **Shared configuration (legacy):** every workspace in the one
  `_vermilian-config` article in the VERM project. This is the default.
- **Per-workspace storage:** one `_vermilian-ws-<workspaceId>` article per
  workspace (ADR-0011 §4). Workspaces, folders, projects, board settings and
  "Not this week" dismissals are written to the workspace's own article.

Two pieces of state decide which one a machine uses:

| State | Where | Written by |
| --- | --- | --- |
| This machine's mode and the activation it joined | `workspace-storage.json` in the user-data directory (mode `0600`) | Activation and return to legacy only |
| Whether per-workspace storage is active, its generation, and the article stamps at activation | The `_vermilian-storage-activation` article in VERM | Activation and return to legacy only |

Nothing switches on startup or install. A missing `workspace-storage.json` means
legacy. **Every configuration write checks both first, reading the marker from
YouTrack afresh each time, and fails closed:** if the marker cannot be read, is
duplicated or is malformed, is missing or retired when this machine expects it
active, or belongs to another generation, or the local file cannot be read,
nothing is saved and a toast says why. No cached marker ever authorizes a
write.

**Remaining limitation.** YouTrack has no compare-and-swap. A marker change
that lands in the one round trip between a write's check and that write is not
seen by that write; the next write is refused. Two machines activating at the
same instant can still both write a marker; the marker read-back or the
duplicate check then blocks writes everywhere until it is resolved (see
*Recovery*).

`_vermilian-config` and the Jira profile article are **never** written by
activation or return to legacy. Vermilian v1.2.10 and older never read the
marker and cannot be stopped by it: their writes to `_vermilian-config` are
detected afterwards (Settings shows a warning), not prevented. Upgrade every
machine before activating.

### Rollback compatibility, build inventory and retirement (VERM-250)

ADR-0015 D10 safeguards for M5 (Fedora) and M7 (macOS). Kevin runs every script below on his
computers; agents prepare and test them only on fixtures (`pnpm test:rollback`, which `pnpm test`
also runs). None of them runs a build, contacts a tracker or deletes anything. Every SQLite read is
made on a private copy of the database and its `-wal`/`-journal` (never `-shm`), so a check never
modifies what it examines.

- **The data minimum** is the higher of `minimum_build` in `workspace-storage.json` (machine-local
  mode) and the schema-4 `compatibility` row in `vermilian-state.sqlite`. Data from before
  machine-local workspaces has none (0). A record that is missing, unreadable or invalid where the
  format requires one is *unknown*, and every check refuses unknown, like the application.
- **A build's DATA_BUILD** is read from the repository at the build's commit
  (`app/src/shared/storageActivation.ts`; none means 0). The commit comes from the version tag
  (`Vermilian-1.9.0-x64.AppImage` → `v1.9.0`), the preview name (`Vermilian-preview-<commit>`), or,
  for a macOS app copy, the commit stamped in its `app.asar`. A build that cannot be identified is
  refused. The clone must have its tags (`git fetch --tags`).

**Inventory (read-only).** `bash app/scripts/vermilian-inventory.sh [--required-build N] [--tsv <file>]`
lists every build (path, version, commit, SHA-256, DATA_BUILD, whether it predates VERM-206
`cc76362` and VERM-207 `dcf881a`, compatible or not, and whether it sits in a launcher directory,
a rollback directory or the archive) and every launcher: symlinks in `~/Applications` and
`~/.local/bin`, desktop entries, the targets of `~/tmp/vermilian-preview-rollback*.sh`, and on macOS
`/Applications/Vermilian*.app` and the Dock. The required build defaults to the higher of 1 (the
minimum the migration publishes) and the current data's minimum. Exit 0: no launcher or rollback
target resolves to an incompatible or unidentified build; exit 3: one does.

**Retirement (M5 and M7 install tickets, after the recovery build is installed, its checksum
verified and a test launch made on an isolated copy of the data).**

```bash
bash app/scripts/retire-builds.sh --recovery <compatible build> --recovery-sha256 <hex>           # plan; changes nothing
bash app/scripts/retire-builds.sh --recovery <compatible build> --recovery-sha256 <hex> --apply   # with Vermilian quit
```

- Moves every incompatible or unidentified build out of the launcher and rollback directories into
  the archive: `~/Applications/vermilian-historical/` (Fedora) or `~/.vermilian-historical/`
  (macOS, hidden so Spotlight does not offer the apps). A rollback copy moves with its version
  directory and its `checksums.txt`. Names, permissions and contents are kept; each move is
  checked and recorded with its SHA-256 in `RETIRED-<time>.tsv` in the archive. An existing archive
  entry is never overwritten.
- Repoints every launcher symlink that resolves to an incompatible build (`vermilian-stable`,
  `vermilian-preview-previous`, ...) at the recovery build, and archives rollback scripts whose
  target is incompatible.
- Re-runs the inventory and exits with its status. Steps it does not take are printed and keep the
  verification failing until done: a desktop entry that names an incompatible build directly,
  `/Applications/Vermilian.app` on macOS (needs root; the exact `mv -n` is printed), and a Dock item.
- **Permanent deletion of historical builds is not authorized.** The procedure never deletes.

**Rollback on Fedora.** `app/scripts/fldw-rollback.sh` replaces the per-install
`~/tmp/vermilian-preview-rollback-*.sh` scripts and keeps their protections. It points
`~/Applications/vermilian.AppImage` at the target, and refuses, changing nothing, while Vermilian
runs or when the target's SHA-256 is not the one given.

```bash
bash app/scripts/fldw-rollback.sh --target <AppImage> --sha256 <hex> [--check]                       # app-only
bash app/scripts/fldw-rollback.sh --worklog-template <backup-dir> > worklogs.txt                     # then complete it
bash app/scripts/fldw-rollback.sh --target <AppImage> --sha256 <hex> --restore-data <backup-dir> --worklogs worklogs.txt [--check]
```

- **App-only rollback** (keep the data): refused when the data's minimum is unknown or above the
  target's DATA_BUILD, and while any timer file exists (`timer-state.json`, `timer-recovery-*.json`:
  a running timer, or a posting, uncertain, held or claimed worklog). A target from before
  VERM-206/207 re-sends held time on its own, which this refusal prevents.
- **Data-restoring rollback**, refused at the first failing check, in this order: (1) the backup
  does not match its manifest or fails `integrity_check`, or its minimum is above the target's
  DATA_BUILD or unknown; (2) the current data holds timer or worklog recovery state; (3) the backup
  does; (4) the worklogs submitted since the backup are not listed and confirmed in the record;
  (5) a tracker was unreachable or a worklog is unmatched or uncertain.
- **The worklog record.** `--worklog-template` lists the backup's tracker connections (the
  YouTrack server in its `app-config.json`, every Jira site in its cached workspace configuration)
  with every status `TODO`. Kevin reads each tracker's worklogs since the backup (YouTrack:
  `work author: me work date: <since> .. Today`), marks each connection `listed` or `unreachable`,
  adds a `worklog <tracker> <issue> <date> <duration> confirmed|unmatched|uncertain` line for each,
  and signs it with `confirmed-by <name>`. Restoring local data never removes a worklog already
  submitted; the record is so the restored state is understood, not undone.
- **Legacy cache protection.** An incompatible build started after migration rewrites its
  `workspace-config.json` cache (VERM-249 finding). A data-restoring rollback never carries that
  cache over: the restored directory holds the backup's verified copy (checked byte for byte after
  the swap), and the replaced data, modified cache included, stays as
  `~/.config/Vermilian.preview-<time>` as evidence. The report names the cache as excluded when it
  differs from the backup's.

**Rollback on macOS.** `app/scripts/mac-preview.sh` gains the same checks:
`--rollback-check [--target <app>]` (app-only, before starting an older app on the current data),
`--worklog-template <backup-dir>`, and `--restore-data <backup-dir> --worklogs <record> [--target <app>]`.
The target is the app that will open the data, `/Applications/Vermilian.app` by default.

**Tracker writes are not stopped by any of this.** The local schema and minimum-build guards
protect local data only: an older build can still submit worklogs, comments and field updates to
YouTrack or Jira. That is why incompatible builds are retired from normal launch paths before
production migration.

### Before activating (live activation needs Kevin's explicit approval)

Live activation on a real host is a separate, approved step: APP-65 (FLDW) and
APP-66 (Mac). Before it:

1. Every machine that runs Vermilian runs a build that contains VERM-53.
2. On the host, every credential reference in use resolves: at least
   `youtrack-1` and `anthropic-1`, and `jira-1` when the Jira profile will
   become a workspace. These three resolve through the Settings YouTrack
   token, Claude key and Jira token sources, so the **Test** buttons in
   **Settings → Connection**, **AI** and **Jira** are a first check.
   Activation itself runs the real resolution check for every reference the
   workspaces name, and refuses, naming the reference, if any fails.
3. **Settings → Workspace storage → Preview migration** shows each workspace as
   *will be created* or *already migrated*, and nothing as *CONFLICT*,
   *AMBIGUOUS* or *cannot be read*. The preview writes nothing.

### Activating (first machine)

1. **Settings → Workspace storage.** Optionally enter a name for a new Jira
   workspace (only if a Jira profile is set up; empty keeps the profile as it
   is).
2. **Preview migration**, read the list, then **Activate per-workspace
   storage…** and confirm.
3. Vermilian then, in order: pauses edits to `_vermilian-config` for the
   whole activation; if an edit is unsaved (debounced, retrying, in flight or
   refused earlier), writes it and reads it back, and **refuses to start** if
   that does not succeed — with no unsaved edit nothing is written; reads
   both source articles; writes a backup to
   `storage-activation-backups/activation-<UTC time>.json` (directory `0700`,
   file `0600`, never overwritten, never pruned) and verifies it reads back
   exactly; dry-runs the migration; resolves every credential reference;
   runs the VERM-44 migration and requires `complete: true`; re-reads both
   sources and stops if either changed; records every workspace article's
   stamp; writes the marker (new generation) and verifies it; and only then
   writes `workspace-storage.json`.
4. Success shows **Per-workspace storage activated** and the backup path.

### Joining (every other machine)

Once one machine has activated, every machine still on legacy storage shows
**Configuration changes are not being saved** and saves no configuration. On
each one: **Settings → Workspace storage → Use per-workspace storage on this
computer…** and confirm. Joining checks that every workspace article is
readable and every credential reference resolves on *this* machine, then
switches. Nothing is migrated again and no backup is written.

### Verifying

- **Settings → Workspace storage** shows **Per-workspace storage since
  <date>** in green.
- `workspace-storage.json` holds `"mode": "per-workspace"` and the marker's
  generation.
- The backup holds both source articles:

  ```bash
  jq '.articles[] | {role, articleId, updated}' "<user-data>/storage-activation-backups/activation-*.json"
  ```

### How to tell activation failed

Activation reports **Not activated** with the cause, and in every case below
this machine stays on `_vermilian-config`, which stays authoritative:

| Message (starts with) | Cause | What to do |
| --- | --- | --- |
| Your latest configuration change could not be saved to YouTrack | An edit to `_vermilian-config` was unsaved and could not be written and verified (YouTrack unreachable or refusing, or the write guard refused it) | Nothing was migrated and the edit is kept and retried; activate again once YouTrack accepts the save |
| An activation is already running on this computer | A second activation request while one runs | Wait for the first to finish |
| The backup … could not be written / did not read back | Disk or permission problem in the user-data directory | Fix it and run activation again |
| Migration cannot complete | An existing workspace article conflicts, is duplicated or unreadable; or the Jira profile is invalid | Fix the article named in the message in YouTrack, then preview again |
| A credential reference does not resolve | The named reference has no working source on this machine | Fix the host's source for it; no fallback is used |
| Migration did not complete | A create failed part-way | Run again: articles already created are found unchanged |
| The configuration changed while it was being migrated | Another machine or an older Vermilian saved `_vermilian-config` | Run again to migrate the current configuration |
| The storage activation marker … could not be verified | The marker write raced another machine, or there are now two markers | See *Marker cannot be verified* below |
| Per-workspace storage was activated, but this machine could not record the switch | The marker is active; `workspace-storage.json` could not be written | Run activation again on this machine; it joins |

Workspace articles created by a failed run are kept, never deleted.

### Deleting a workspace

**Manage workspaces… → Delete** permanently deletes the workspace's
`_vermilian-ws-<id>` article from YouTrack, for every machine. It cannot be
undone from Vermilian. Its board settings and dismissals go with it, unless its
projects are moved to another workspace, in which case their board settings
move too. The YouTrack or Jira projects themselves are never touched.

The projects are moved first, then the article is deleted. If the delete then
fails, the projects are in both workspaces and nothing is lost: run it again.

| Message (contains) | Cause | What to do |
| --- | --- | --- |
| uses a different server | The chosen destination is on another server or tracker | Choose a workspace on the same server, or Unassigned |
| was changed elsewhere | Another machine edited the workspace during the delete | Review the workspace, then delete it again |
| At least one workspace must exist | It is the only usable workspace | Create another workspace first |
| could not be confirmed gone | YouTrack accepted the delete, but the check afterwards failed | Reload and check the workspace list before retrying |

Deleting a workspace counts as a change since activation, so **Return to the
shared configuration** is refused afterwards.

### Returning to the shared configuration (safe rollback)

**Settings → Workspace storage → Return to the shared configuration…** and
confirm. It is allowed **only when nothing has changed since activation**:
every workspace article still has the stamp recorded in the marker, no
workspace was added or removed, and neither `_vermilian-config` nor the Jira
profile article moved. Then the marker is retired (verified), this machine
returns to legacy, and the workspace articles are kept. Every other machine
still on per-workspace storage then blocks configuration changes until it is
returned too (the same button; it returns locally because the marker is
already retired).

If anything changed, it is **refused and nothing changes**: returning would
hide configuration that exists only in the workspace articles. Vermilian never
copies workspace articles back into `_vermilian-config`.

### Manual reconciliation (when the return is refused)

The normal answer is to stay on per-workspace storage and fix forward. If the
shared configuration really must come back:

1. Stop Vermilian on every machine.
2. In YouTrack, compare each `_vermilian-ws-<id>` article with the matching
   workspace in `_vermilian-config` and copy any change you want to keep into
   `_vermilian-config` by hand (names, folders, projects, `boards`,
   `dismissals`). Anything not copied stays only in the workspace articles,
   which are kept.
3. Edit `_vermilian-storage-activation`: set `"state": "retired"`, set
   `"retiredAt"` to the current UTC time, and add 1 to `"sequence"`.
4. Start Vermilian on each machine and use **Return to the shared
   configuration…**: with the marker retired it returns locally.

### Recovery

> **Legacy installations only.** Every repair below that edits or deletes a shared workspace
> configuration article (`_vermilian-config`, `_vermilian-ws-<id>`,
> `_vermilian-storage-activation`) applies only to a legacy installation **before** ADR-0015
> migration. After migration, workspace configuration repairs are local (see *Local storage policy
> and the state database* and *Machine-local workspaces and v2.0.0*); operations on the legacy
> archive and the master-plan article follow their own approved requirements.

**Marker cannot be verified** (writes blocked on every machine, "could not
verify which configuration storage is active"): in YouTrack, list the VERM
articles titled `_vermilian-storage-activation`. If there are two, keep the one
whose `generation` matches `workspace-storage.json` on the machine that
activated and delete the other. If the one marker is malformed, restore its
JSON from a correct copy (it holds no secrets) or, if per-workspace storage was
never used, delete it and remove `workspace-storage.json` on every machine.

**`workspace-storage.json` unreadable** (writes blocked on that machine):

- **Only on a positively identified legacy installation** — the installed build is a v1.x release,
  the data directory has no `vermilian-state.sqlite`, and no ADR-0015 migration has ever been run on
  this computer: with Vermilian stopped, copy the unreadable file aside as
  `workspace-storage.json.damaged-<UTC time>` (keep it), delete the original to return the machine
  to legacy, then join again from Settings if the marker is active.
- **On a migrated installation, or whenever the storage mode cannot be established reliably:** do
  **not** delete or reset `workspace-storage.json`, and do not fall back to legacy storage. Stop
  Vermilian, keep the file as it is, copy it and the data directory's other state files to a dated
  evidence folder, and use the approved recovery procedure (*Machine-local workspaces and v2.0.0*;
  Settings ▸ Health and Consistency once available). Make no other change until the recovery is
  decided.

**`_vermilian-config` damaged by an older client:** the activation backup holds
its content as it was at activation. Extract it and paste it into the article
in YouTrack:

```bash
jq -r '.articles[] | select(.role == "config") | .content' "<user-data>/storage-activation-backups/activation-<time>.json"
```

Backups contain configuration (names, project IDs, board settings), never
credentials. Keep them in the user-data directory; never commit them.

---

## Enabling shared project membership (VERM-134) — planned, not yet available

> **Superseded by ADR-0015 (2026-12-10).** Shared membership across computers will not be built.
> Non-exclusive membership is delivered on one computer instead (VERM-208, restructured). Do not
> follow the procedure below; it is kept for history.

**No released version has this control, and ADR-0013 is Proposed.** Do not raise the marker by hand.
This procedure was approved in direction on 2026-12-02; the commands are written when it is built. Every step marked **Kevin** needs
his explicit approval.

Why it is strict: a marker alone does not stop a save already past its check. In a test of the
released v1.8.1, such a save stripped a shared project and reported success. The procedure removes
the running apps instead.

1. **Upgrade every installation** (FLDW, the Mac, any other). On each, confirm the version and that
   per-workspace storage is active in Settings.
2. **Stop editing, then quit every instance.** First wait for saves to finish with no error or "could
   not sync" notice, with the network up: the interface may hold a save made offline in memory. Use
   Quit, not the window's close button (on macOS closing can leave the app running). If quitting
   reports unsaved changes, do not choose *Quit without saving*; resolve it first.
3. **Confirm nothing is running**, on each computer, including one that is asleep or suspended:

   ```bash
   pgrep -fil vermilian || echo "none running"
   ```

   Check any match: a terminal in the repository also matches. Then wait 60 seconds, so a request
   already sent has been answered.
4. **Back up and verify.** Start the new version on one computer only. It saves every workspace
   document, every membership record and the marker, then reads them back. Stop if it reports any difference.
5. **Kevin: enable the marker.** The app raises it and reads it back.
6. **Re-read every workspace document and membership record** and compare them with the backup and
   with each other. Any difference means another
   writer was running: do not continue.
7. **Kevin: enable shared membership.** A separate production approval.
8. **Start the other computer** and confirm it shows the same workspaces and projects, and the same
   marker.

**If any check fails:** quit every instance again, keep the backup, and lower the marker only through
*Return to exclusive membership* (planned), which lists every shared project and changes nothing until
Kevin chooses. Never restore a whole old document over a newer one.

**After enabling,** create, delete or rename workspaces, and change folders or connections, on one
computer at a time. Boards, tickets, adding or removing projects, and Runways work on both.

**Membership records** are comments on a record article. Do not edit or delete them in YouTrack. If
Vermilian reports an edited, missing or deleted record, stop changing projects and recover from the
backup (planned, VERM-153).

**Older versions:** v1.2.10 and earlier never read the marker and write only the old shared article.
v1.8.1 is the version tested; it reads workspaces and refuses configuration saves begun after the
marker is raised, except the Jira profile article, which per-workspace storage does not use.

## Stand-up status mapping (VERM-114)

Stand-ups and the Priority Desk Daily Review read each YouTrack project's own
**Status** field and never use a built-in list of status names. For every
project in the active workspace, Vermilian reads the project's field
configuration (`/api/admin/projects/<shortName>/customFields`) on the
workspace's own connection, then decides what each Status value means:

| Value | Default role | Stand-up group |
| --- | --- | --- |
| Resolved (`isResolved`), e.g. `Done`, `Fixed`, `Duplicate` | `done` | Done |
| `Wont do` (also spelt `Won't do`, any case) | none | Not reported |
| `In Progress`, `Working on it`, `Doing`, `In development`, `In review` | `inProgress` | In progress |
| Any name starting `Waiting` | `waiting` | In progress |
| `Blocked`, `Impeded` (any case) | `blocked` | Blocked |
| Anything else | `todo` | Not reported |

`Wont do` is the only resolved value left out of completed work by default.
Every other resolved value, including `Duplicate`, `Obsolete` and `Rejected`,
counts as done unless the project's override maps it to a role with no
stand-up group (`todo` or `deferred`); see the worked example below.

Results are read in pages of 100 until YouTrack has no more, with no upper
limit: old completed issues match too and are dropped only after the read, so
a project with years of history still gets today's report. If YouTrack returns
the same page again instead of moving on, the stand-up stops with an error
rather than showing a partial report.

Daily Review reads only the active workspace. A request for any other
workspace is refused before its credential is resolved; a review that started
before you switched workspaces still finishes, and its result is kept with the
workspace it was for.

The query and the displayed groups are built from the same mapping, and the
query names only values the project actually has. If a project has no value
for a group, the stand-up names the project and the group it is missing
("OPS: no Status value is mapped to blocked …") and still reports the other
groups.

### Overriding the mapping for one project

Per-workspace storage only: legacy storage always uses the defaults above.
Overrides live in the workspace's own `_vermilian-ws-<workspaceId>` article
in the VERM project, under `youtrackProjects`, keyed by project short name.
Each entry maps an exact Status value to one of `todo`, `inProgress`,
`waiting`, `blocked`, `deferred` or `done`. Values not named keep their
default.

Worked example: project `OPS` uses `Stuck` for blocked work, its team wants
`Wont do` listed as completed, and it does not want `Duplicate` counted as an
accomplishment:

```json
"youtrackProjects": {
  "OPS": {
    "statusRoles": {
      "Stuck": "blocked",
      "Wont do": "done",
      "Duplicate": "deferred"
    }
  }
}
```

1. Stop Vermilian on every machine that uses the workspace, so none of them
   writes the article while you edit it.
2. In YouTrack, open the article `_vermilian-ws-<workspaceId>`, add the
   `youtrackProjects` block at the top level of the JSON, and save.
3. Start Vermilian and generate a stand-up. `Stuck` issues now appear under
   Blocked, recently closed `Wont do` issues under Done, and `Duplicate`
   issues nowhere. A name that is not
   one of the project's Status values is ignored, and the stand-up says so.

To return a project to the defaults, delete its entry. A mapping editor in the
app is a planned follow-up.

## Task creation field values (VERM-115)

New task and AI create take Status, Priority and Category from the selected
project's own configuration in YouTrack. They read
`/api/admin/projects/{id}/customFields` on the active workspace's connection,
using the same reader the stand-up uses. Nothing is configured in Vermilian.
To change what the form offers, change the project's fields or bundles in
YouTrack. The form shows the project's active values, defaulting to its
configured default or blank. A blank field is left out of the create request.

Before sending, the main process re-reads the project and checks the
workspace and every value. If any check fails, nothing is sent.

| Message (contains) | Cause | What to do |
| --- | --- | --- |
| Could not load this project's fields … Retry | The field read failed (YouTrack unreachable, or the workspace credential cannot read the project) | Click **Retry**; the draft is kept. If it persists, check the workspace's YouTrack credential |
| `<Field> "<value>" is not a value in this project` | The value is no longer offered (the bundle changed while the form was open), or a caller sent a stale value | Pick another value; **Refresh project options** re-reads the project |
| AI suggested `<Field> "<value>"` … Cleared | Claude proposed a value the project does not have | Choose a value or leave it blank |
| The active workspace changed before the task was created | The workspace was switched while the form was open | Reopen the form in the workspace you want |
| YouTrack rejected the request but did not identify the field | YouTrack refused the create with its unfilled `({1})` template, and a fresh read still offers every value sent | Click **Refresh project options** and try again; if it repeats, compare the form's values with the project's fields in YouTrack |

The `({1})` refusal recorded on 2026-11-24 read
`An Open-type entity with the specified name ({1}) was not found`. Whether
`Open` was the refused value is unconfirmed, and the word is never used to name
a field. Vermilian names a field only when the response itself names it, or
when a fresh read confirms the submitted value is no longer offered.

The automatic `Date time entered` timestamp is sent only when the project
defines that field as a `date` or `date and time` field. It is sent with the
`$type` that field takes on issues: `DateIssueCustomField` for `date`,
`SimpleIssueCustomField` for `date and time` (the type of `Date time entered`
in every current project). A project without the field, or with another
type, gets no timestamp, rather than a refused create.

Every options read and create runs on the YouTrack connection of the
workspace the form or AI request came from. A workspace switch cancels a
pending read or create before anything is sent, and the AI create message
"The active workspace changed while the AI was answering" means exactly this.

## OpenBao credential storage (VERM-64)

### What this is

OpenBao is the fourth credential source, beside a shell command, a file and Electron
`safeStorage`. A credential switched to OpenBao is read only from OpenBao, over its HTTP API
(KV v2), in the main process. The renderer never receives a stored credential or an OpenBao token.

**How this changes the original VERM-64 signing requirement.** macOS ties a `safeStorage` keychain
item to the build that created it, and ad-hoc signed builds change identity on every release.
Credentials in OpenBao never touch that keychain item, so upgrades cannot lock them out. Apple
Developer ID signing is no longer needed for credential persistence. It remains a separate,
optional concern for distribution (Gatekeeper and notarization).

### Scopes and isolation

Settings configures one **scope** at a time, and scopes share nothing:

| Scope | Covers | Stored under `openbaoScopes` key |
| --- | --- | --- |
| This machine's Settings credentials | The YouTrack, Claude and Jira credentials from Settings. Vermilian loads the workspace list with the YouTrack one | `_settings` |
| The active workspace | That workspace's tracker and Anthropic credential references. Needs per-workspace storage | The workspace ID |

Each scope has its own server, namespace, KV mount, secret path and login, and logs in for itself.
A workspace never reads another workspace's scope.

### Which instance holds a credential

Store a scope's credentials in the OpenBao instance designated for the host where Vermilian uses
them. That includes work-service credentials, such as a Jira token, that are already authorized
for use on that host. What stays separate is each instance's own administration and
authentication material. Give every scope its own least-privilege AppRole, scoped to its own
secret path, and never reuse a policy, AppRole, SecretID or token on another instance. Vermilian
assumes nothing is shared between instances.

**Example: the Settings scope on the FLDW.** The FLDW's designated instance is the home OpenBao
server, so the FLDW's Settings scope keeps the YouTrack, Claude and Jira credentials there, the
work Jira token included. It logs in with an AppRole of its own whose policy covers only that
scope's secret path. On a work laptop, the same Jira token goes in that laptop's own designated
instance, under that instance's own AppRole.

`app-config.json` holds connection details and references only. The AppRole SecretID or token is
read from your command or file at login and kept in memory.

### Prerequisites

- A KV **version 2** mount.
- HTTPS for any remote server. Plain `http://` is accepted only for this machine (`127.0.0.1`,
  `localhost`, `[::1]`, `host.docker.internal`).
- A dedicated, least-privilege identity for each scope. Never use a root, administrative or
  break-glass token.

Policy for a scope using mount `secret` and path `vermilian/work`:

```hcl
path "secret/data/vermilian/work/*" {
  capabilities = ["create", "read", "update", "delete"]
}
```

AppRole is the recommended login. Keep the SecretID outside OpenBao, in a `0600` file or behind a
command such as a password manager CLI, so that OpenBao login never depends on OpenBao itself.
A short-lived token from a command is also supported. Do not point either at a long-lived token.
If the SecretID has a use limit, allow for one login per token lifetime and per app start.

### Configure and migrate

1. Open **Settings → OpenBao credential storage** and choose the scope.
2. Enter the server address, KV mount, secret path and login, then **Use this connection**.
3. **Test connection**. It reports connected, unreachable, sealed, login rejected, insufficient
   permissions, secret not found, or incomplete configuration.
4. **Move credentials to OpenBao**. Each credential is read from its current source, written,
   read back and compared. The scope switches over only after every credential verifies. Every
   credential in the scope that has a source is moved, and you cannot pick which ones. For the
   Settings scope that is Jira too, whenever a Jira token command, file or saved value is set.
   Clear a credential's source first if it should not go to this instance.
5. Restart Vermilian and confirm the board loads.
6. Optional: **Remove local copy** deletes the saved keychain-encrypted copy, after confirming the
   OpenBao copy is readable. A configured command or file is left as it is.

The migration can be repeated safely. A location already holding the same value is accepted. A
location holding a **different** value stops the migration and nothing is overwritten: choose
another secret path, or resolve the difference in OpenBao.

### First move on a Mac with an old keychain item

If an ad-hoc build can no longer read its saved credential, migration stops at that credential
because there is no readable original. Paste the value into that credential's field in the OpenBao
section and choose **Store**. This needs no keychain repair.

### Failure and recovery

| Symptom | Meaning | Action |
| --- | --- | --- |
| Server unreachable | Network, VPN or server down | Restore access. Vermilian keeps OpenBao selected and retries on the next operation |
| Sealed | OpenBao is sealed or uninitialized | Unseal the server |
| Login rejected or expired | SecretID or token revoked, expired or wrong | Issue a new one, update its file or command, then **Test connection** |
| Login secret unavailable | The command failed or the file is unreadable | Fix the command or file |
| Insufficient permissions | Policy does not cover the path | Correct the policy |
| Secret not found | Deleted, or the path changed | Restore the version in OpenBao, or **Store** the value again |

Operations that need a credential stop while OpenBao is unavailable. There is no offline cache.
Vermilian never switches to the keychain, a plain-text file or another workspace's server by itself.

To go back to the previous source, choose **Stop using OpenBao** for that credential. The copy in
OpenBao is kept. If you already removed the local copy, enter the credential again in Settings first.

### Rotate or revoke access

- **Rotate the SecretID:** issue a new one, update the file or command, **Test connection**, then
  destroy the old SecretID.
- **Rotate a stored credential:** paste the new value in the OpenBao section and choose **Store**.
- **Revoke Vermilian's access:** destroy the SecretID and revoke its tokens. Vermilian then reports
  the login as rejected.

### Testing

`app/src/main/services/openbaoLive.test.ts` runs against a real, disposable dev server and is skipped
unless `VERMILIAN_OPENBAO_TEST_ADDR` and `VERMILIAN_OPENBAO_TEST_ROOT` are set. It creates policies
and seals the server, so never point it at a real instance. When starting a dev server, set `HOME`
to an empty directory and pass `-dev-no-store-token`, so it cannot replace a stored CLI token.

---

## Damaged settings file or workspace layout (VERM-166)

Both files are in Vermilian's user data directory (`~/.config/Vermilian/` on Linux). The message on
screen gives the full path.

### Settings: `app-config.json`

When the file exists but cannot be read, a message stays at the top of the window and no settings
changes are saved. Vermilian changes nothing until you choose:

| Action | What it does |
| --- | --- |
| **Try again** | Reads the file again, for example after you repaired it or its permissions |
| **Restore last good settings** | Replaces it with `app-config.json.last-good`, whose date is shown. Disabled, with the reason, when that copy is missing or damaged |
| **Start with defaults** | Asks for confirmation, then replaces it with default settings. Not available while a timer runs |

Files that can appear beside it:

| File | Meaning |
| --- | --- |
| `app-config.json.last-good` | Copy of the settings last saved, or of the first valid settings found at start-up. Holds no credentials |
| `app-config.json.damaged-<UTC time>-<random>` | The damaged file, unchanged and with its original permissions |
| `app-config.json.last-good.kept-<UTC time>-<random>` | The earlier last good copy, kept before starting with defaults or after the settings file went missing |
| `app-config.json.<process>-<random>.tmp` | Left by a crash during a write. Never read |

The `damaged`, `kept` and `.tmp` files are never removed automatically. Delete them once they are no
longer needed, with Vermilian closed. A `damaged` file can hold anything the original did.

To put one back by hand: quit Vermilian, copy it over `app-config.json`, run
`chmod 600 app-config.json`, and start Vermilian. No message at the top of the window means it was
read.

### Workspace layout: `workspace-config.json`

This is a local copy of the shared layout (legacy storage only). If it is damaged, the shared layout
is used and the damaged file is kept as `workspace-config.json.damaged-<UTC time>-<random>`. If there
is no shared layout either, for example offline, the left rail shows an error with **Try again**.
Nothing is created, saved or shared in that state. Reconnect to YouTrack, or put a valid copy back,
then choose **Try again**.

### What the file writes guarantee

- Contents are flushed before the rename, and the directory after it where the platform supports it.
  Windows does not support the directory step.
- Files are owner-only. Existing permissions are never widened.
- Writes are in order within one Vermilian process only. Two processes on one profile cannot corrupt
  the file, but one can replace the other's change.

## Configuration article identity and stand-up saves (VERM-167)

### The configuration article

Applies to legacy storage. Before every write, Vermilian reads `_vermilian-config` again and checks
the server, article ID, project (`VERM`), title and format. It remembers them for one server in
`article-config-identity.json` in the user data directory. That file is only a starting point: the
article itself decides. `article-config-id.txt` from earlier versions never selects an article, and is
removed once the new file is stored.

| Message | What to do |
| --- | --- |
| *N articles in project VERM are named `_vermilian-config`* | Rename or delete all but the right one, then change something or use **Force resync** |
| *...is not a Vermilian configuration* | Restore the content from the article's history in YouTrack |
| *...can no longer be found in project VERM* | Check your access, and whether it was renamed, moved or deleted. **Force resync** creates a new one if it is really gone |
| *...is not in project VERM* | Move it back to that project |
| *A configuration change made on the previous YouTrack server...* | The change was not sent anywhere. Make it again if it is still needed |

In all these cases nothing is written to YouTrack, and the edit stays unsaved until you resolve it.
**Force resync** discards unsaved edits.

YouTrack cannot make a write conditional. Someone who renames or moves the article in the moment
between the check and the write is not noticed.

### Stand-up notes

A save only adds to `standup-<date>.md`. If the entry cannot be written whole, the part written is
removed and the failure is shown. While an entry is being added, `standup-pending.json` in the user
data directory holds its text, so a crash part-way is tidied by the next save, and the same report is
not added twice. Text you typed after a partial entry is never removed, so in that case the partial
entry stays for you to delete. A crash while a new file is being made can leave a hidden
`.standup-<date>.md.<random>.tmp` in the notes folder, which is safe to delete.

Saves are in order within one Vermilian process only.

## Timer checkpoint and crash recovery (VERM-168)

A running timer saves a checkpoint every 5 seconds so a crash does not lose its time. The main
process owns it, and logs each timer's time at most once.

| File (in `~/.config/Vermilian`) | Meaning |
| --- | --- |
| `timer-state.json` | The running timer's checkpoint (`phase: running`), or a Stop in flight (`posting`), or a Stop whose clean-up failed after YouTrack accepted it (`posted`) |
| `timer-recovery-<id>.json` | Time from an earlier run, waiting to be logged or decided; `phase: held` is time YouTrack refused, held for you (VERM-207) |
| `timer-recovery-<id>.claimed-<pid>.json` | The same, held by the Vermilian with that process id |

- **At start**, once per run: a checkpoint left by a run that has ended becomes a recovery file. A
  plain checkpoint of a minute or more is logged once (toast "Logged N min … from your previous
  session"); under a minute is removed. A `posted` one is removed unlogged. A `posting` one, or a
  post whose answer was lost, opens **Was this time logged?**, and is never posted without your
  answer. A post that failed before anything was sent keeps its file and is tried again at the
  next start; that is the only automatic retry. A post YouTrack refused (400, 404, 410, 422) or
  that failed authentication (401, 403) logged nothing: its file is marked `held` and **Time not
  logged** opens. Held time is never sent again on its own, at any start (VERM-207).
- **Time not logged** (held time). *Log N min to <ticket>* sends it once, to the same ticket or
  another one you type; after a 401 or 403 Vermilian first checks the credential and sends
  nothing if the check fails (fix it in Settings first). *It is already logged* removes it.
  *Keep holding* asks again at the next start. *Discard…* asks for a second confirmation, then
  removes the time without logging it. If a new submission's answer is lost, the time moves to
  **Was this time logged?**; if YouTrack refuses it again, it stays held with the new reason.
- **Never recovered:** this run's own timer (closing Settings, or any view, logs nothing), and a
  checkpoint or recovery file whose owning Vermilian process is still running.
- **Was this time logged?** Open the issue in YouTrack and check its time log. *It is not there:
  log N min* posts it once; *It is already logged* removes it; *Decide later* keeps it and asks
  again at the next start.
- **Rollback limit:** v1.9.0 and earlier read only `timer-state.json` and recover it without
  asking. A `posting` checkpoint left there (a crash during a Stop) would be logged by an older
  version. Recovery files are invisible to it. A version from before VERM-207 reads a `held`
  recovery file as plain time and posts it again at every start, without asking.
- **Downgrading while held time or a "Was this time logged?" question is unresolved is unsafe.**
  The refusal itself logged nothing, but an older build re-sends the time on its own: if one of
  those posts is created in YouTrack and its answer is lost, the older build can send it again
  and log the time twice. Rolling back does not remove that risk. Before downgrading to a build
  without VERM-207 (or VERM-206), resolve every **Time not logged** and **Was this time logged?**
  entry, so that no `timer-recovery-*.json` file is left. Never restore an older copy of
  `timer-state.json` or a recovery file over the current ones while a submission is unresolved.
- **By hand:** quit Vermilian first. Deleting a recovery file discards that time; nothing else
  reads it.

## Dependency maintenance (VERM-55)

Dependabot (`.github/dependabot.yml`) checks `app/` (npm) and the workflows (GitHub
Actions) weekly. To keep its queue from building up again, it groups updates:

| Pull request | What it carries |
| --- | --- |
| One per lockstep group | `typescript-eslint`, `electron-forge`, `react`, `playwright`, `dnd-kit`. Each group's packages must move together |
| `npm-minor-patch` | Every other compatible minor or patch npm update, in one weekly PR |
| One per major | Any major update, e.g. Electron or Electron Forge, on its own |
| `@anthropic-ai/sdk` | Always on its own; test AI create, recommendations and stand-up |
| `github-actions` | Every action pin update, in one PR |

The ignores for `@vitejs/plugin-react >=6`, vite majors and `typescript >=6.1.0` stay in
place. "Dependency constraints worth knowing" in the repository's agent notes explains why.

### Policy

- **Weekly review.** Once a week, merge or close the open Dependabot PRs. Routine
  (grouped minor/patch) PRs merge once CI passes and the packaged e2e suite has run
  locally. Leave none open longer than two weeks: when PRs pile up they conflict with each
  other on `pnpm-lock.yaml` and none of them can merge.
- **Security updates at once.** A Dependabot security alert or security PR is handled
  as soon as it is seen, outside the weekly cadence. Check with
  `gh api 'repos/kevinpinscoe/vermilian/dependabot/alerts?state=open' --jq length`.
- **A security upgrade must be a net security improvement** (VERM-55, VERM-193). Dependabot
  raises alerts only for the versions in the lockfile, so its alerts cannot judge a version
  not yet installed. On 2026-12-04, tar 7.5.24 fixed alert 117, and four advisories GitHub
  records only against tar 7.5.22 and later became alerts the moment it merged. Before Kevin
  approves a security-driven upgrade, its issue or pull request records:
  1. **Both inventories.** Every published advisory that applies to the installed version
     and to the proposed version, read from the advisory database directly (for example,
     `gh api 'advisories?ecosystem=npm&affects=<package>'`), including any alert that was
     dismissed automatically.
  2. **What changes.** The advisories the upgrade resolves, the ones it newly brings in, and
     the ones it leaves unchanged.
  3. **Reach and impact.** For each of those, whether Vermilian's real execution paths reach
     it (see *Judge a dependency by where it runs* below), what an attacker would need, and
     the worst practical effect.
     Recorded version ranges are a claim, not a proof. Where it matters, compare the code
     between the two versions; a range often starts at the version the reporter tested.
  4. **Compatibility.** Whether the dependents accept the version and use the same API, and
     what was run to show it.
  5. **The justification.** A short statement of why the change lowers practical risk. A
     lower alert count alone is not a justification, nor is a higher one a reason to revert.
  6. **Post-merge check.** After the merge, compare the alerts on `main` with what the
     inventory predicted, and record any difference on the issue before closing it.
- **Majors are compatibility work.** A major update to a runtime or build dependency
  (Electron, Electron Forge, the Anthropic SDK) gets its own YouTrack issue when it needs
  more than a version bump. Do not fold one into a routine PR.
- **Consolidating by hand.** When several PRs conflict, bump them together on one branch
  instead of rebasing each. Close the superseded Dependabot PRs with a comment, but only
  after the replacement is merged and checked on `main`.
- **An automatic dismissal is not risk acceptance** (VERM-55, VERM-193). GitHub's preset
  auto-triage rule *Dismiss low impact issues for development-scoped dependencies* is on by
  default for this public repository. It closes npm alerts in development-scoped dependencies whose
  weaknesses are all on its curated list (resource exhaustion, ReDoS and similar), with no person
  involved. On 2026-12-02 it closed tar alerts 125 and 126, which the build toolchain does reach.
  Such an alert is not reviewed and not accepted. Check for them along with the open ones:
  `gh api 'repos/kevinpinscoe/vermilian/dependabot/alerts?state=auto_dismissed' --jq length`.
  Assess each one like an open alert. Reopen it unless the assessment shows the dismissal is
  right, and record that.
- **Judge a dependency by where it runs, not only by what ships.** Development, build-time,
  packaging and release dependencies are assessed by their real execution paths and their
  software supply-chain exposure. That covers developer machines, CI and release runners, install
  scripts, native builds and anything downloaded and unpacked during a build. Being absent from the
  packaged app is one fact among several, never the whole assessment. For example, until VERM-195 the
  vulnerable tar ran on macOS during `pnpm install` (node-gyp unpacked Node headers before it
  checked their checksum), although no tar code was in any package (VERM-192, VERM-193).
- **Temporary risk acceptance is explicit.** An alert left unfixed is accepted only when Kevin
  approves it in writing, on a YouTrack issue, with its exposure, conditions and an expiry or
  review interval (for tar: VERM-192, reviewed every 30 days under VERM-194). The alert stays
  open, and is never dismissed in place of that record. Each review reassesses the risk, and the
  acceptance ends when the review finds the conditions no longer hold.
- **Release age.** pnpm 11 will not install a version published less than a day ago
  (`minimumReleaseAge`). If `pnpm add` writes a `minimumReleaseAgeExclude` list into
  `app/pnpm-workspace.yaml`, revert it and choose the newest version that is old
  enough. That exclusion list turns off the supply-chain age check for those packages.

### E2e tests and the desktop

The e2e suite must not run on a desktop someone is using unless they have agreed to that session.
`pnpm lint`, `typecheck`, `test` and `package` are always fine.

**On Linux the harness isolates itself** (VERM-154). `pnpm test:e2e`, `test:e2e:fresh`,
`test:e2e:ui`, `test:release-isolation`, `test:live` and a direct `pnpm exec playwright test` all
start a new Xvfb (1920x1080, a display number nothing uses, with its own access cookie), a private
runtime directory and no session bus, and launch the app with `--ozone-platform=x11`. `Xvfb` must be
installed (`xorg-x11-server-Xvfb` on Fedora, `xvfb` on Debian and Ubuntu). Do not wrap the commands
in `xvfb-run`: it is not needed, and its `-a` can attach to a leftover server with a small screen.

Before the first test a preflight starts the app against decoy Wayland, X11 and session-bus sockets
and checks that it reaches none of them (about 6 seconds). If that cannot be proved, nothing runs
and the exit code is not 0. The failed checks go to `~/evidence/VERM-154/<UTC time>/` (or
`/tmp/vermilian-preflight-<UTC time>/` where there is no `~/evidence`). Set
`VERMILIAN_DISPLAY_EVIDENCE_DIR` to choose the directory and to keep a passing report too.

| Message | Meaning |
| --- | --- |
| `could not start a private X display` | Xvfb is missing or failed; its last lines follow |
| `the display isolation could not be proved` | A check failed: name, expected and observed follow |
| `no display was prepared for this run` | A test used the launch helper without the global setup |
| `an isolated display is not available on darwin` | macOS and Windows have no isolation yet (VERM-156) |

UI mode (`pnpm test:e2e:ui`) prints an address on this computer. Open it in a browser; the app
windows stay on the private display. Plain `playwright test --ui` is refused, because it opens its
own window.

When the run ends, fails, or is interrupted or killed, the harness stops the Xvfb it started and
removes its directory, `/tmp/vermilian-display-*`. It leaves every other server alone.

**Physical mode** uses the real desktop, for a session a person has agreed to:

```bash
cd app
VERMILIAN_PHYSICAL_SESSION=release-check pnpm test:e2e
```

It says what it takes over and asks for the session name to be typed at the terminal. Without a
terminal it refuses. To stop every test process and window at once, from any terminal:

```bash
cd app && pnpm test:e2e:stop      # --all also stops isolated runs
```

**The cursor is parked** in the bottom right corner of the private display (VERM-159). Xvfb starts it
in the middle, under every window; when another worker's window came or went, X reported that
position to the window below and moved a drag in progress. The preflight checks it.

**GitHub Actions** runs the whole suite on every pull request into `main` and on `main`
(`.github/workflows/e2e.yml`, job "E2e suite (isolated)", KDA-49), separately from `ci.yml` and with
no retries. It is not a required check. When it fails, the run's `e2e-report` artifact holds the
Playwright report, a picture of each window the failed test had open as its app closed
(`test-results/<test>/at-close-*.png`) and the display preflight report for 7 days:
`gh run download <run-id> -n e2e-report`, then open `playwright-report/index.html`. A test whose app
never reaches `close()` has no picture, so close it in a `finally` or an `afterEach`. Set
`VERMILIAN_E2E_FAILURE_SCREENSHOTS=1` for the pictures in a local run. The artifacts are
public, so tests must use synthetic data only. Do not rerun a failure away: find its cause (VERM-159
was one).

**Portal memory check** (VERM-158): `pnpm test:e2e:portal-memory` runs the full suite and checks that
the desktop's own `xdg-desktop-portal` stays flat. Test runs that reached the real session bus are
the likely cause of its growth to 22 GB in November 2026 (a correlation; which call leaks is not
known).

```bash
cd app && pnpm test:e2e:portal-memory      # about 12 minutes
```

It reads VmRSS, VmSwap and VmData of the portal's user unit every 5 seconds through the run, then
for the same time with no tests, as a control. It never restarts the portal. To run the check on an
existing e2e build, or with another limit: `python3 -I e2e/portal_memory_check.py --limit-mb 20`.

| Result | Exit | Meaning |
| --- | --- | --- |
| `PASSED` | 0 | Same portal process throughout; VmData + VmSwap grew by at most 20 MB over the tests; the suite passed |
| `FAILED` | 1 | The check, expected and observed follow. A restarted portal or an unreadable value also fails |
| `SKIPPED` | 0 | No portal unit here (macOS, CI) |
| `REFUSED` | 2 | `VERMILIAN_PHYSICAL_SESSION` is set |

The report and the suite's log go to `~/evidence/VERM-158/<UTC time>/`. If it fails, look at the
control first: growth there did not come from the tests.

Baseline before isolation (FLDW-47): from 94 MB on 2026-11-04 to 22 GB on 2026-12-02, in one-minute
steps of about 88 MB or more, 85 of 93 of them near Vermilian process starts; about 90 MB a minute on
2026-12-02 from 08:17 to 08:23.

**Outside the harness:** `pnpm start`, and a packaged build started by hand, open on the desktop.
`pnpm test:e2e:report` opens a browser.

### Gate for every dependency PR

```bash
cd app
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test
pnpm package
pnpm test:e2e:fresh          # packaged e2e; also in CI. Isolated by itself, see above
```

`pnpm test:e2e` and `pnpm test:e2e:fresh` are the same: both package an **e2e build**
(`e2e/package-e2e-build.sh`, which sets `VERMILIAN_E2E_BUILD=1`) before running Playwright,
even when `out/` already holds the release package `pnpm package` just made. Only an e2e
build contains the e2e process recorder that `runway-process-boundary.spec.ts` reads
(VERM-106); a release package does not, so running Playwright directly on `pnpm package`'s
output fails that spec, with a message saying to use `pnpm test:e2e`. The script refuses,
like `test:live:package`, when `out/` holds the pinned acceptance build.

`pnpm test:release-isolation` checks the other side: it packages a release build
(`e2e/package-e2e-build.sh --release`) and proves that, even launched with
`VERMILIAN_E2E=1`, it exposes neither recorder debug method and registers neither of its
channels. Run `pnpm test:e2e` afterwards to put an e2e build back in `out/`.

CI runs all of these on the pull request; e2e is its own workflow. The `SQLite packaged check` workflow, which tests the
packaged SQLite module on every platform, runs by itself on any PR that changes
`app/package.json` or `app/pnpm-lock.yaml`. To rerun it by hand:
`gh workflow run sqlite-packaged-check.yml --ref <branch>`.

---

## Rollback Procedure

If `node_modules` becomes corrupt or the linker state is wrong:

```bash
cd ~/Projects/private/vermilian/app
rm -rf node_modules pnpm-lock.yaml
pnpm install
```

Do **not** delete `.npmrc` or `pnpm-workspace.yaml` — they encode required compatibility settings.

---

## Escalation

This is a solo personal project. No escalation path.

---

## Related Runbooks

None yet. Future runbooks for the YouTrack Go CLI and packaging pipeline will be linked here.

---

## Troubleshooting

| Symptom | Likely Cause | Resolution |
| --- | --- | --- |
| `node-linker must be set to "hoisted"` on `pnpm start` | `nodeLinker: hoisted` missing from `pnpm-workspace.yaml`, or ran `pnpm install` before it was set | Verify `pnpm-workspace.yaml` has `nodeLinker: hoisted`, then `rm -rf node_modules && pnpm install` |
| `[ERR_PNPM_EXOTIC_SUBDEP]` on `pnpm install` | `block-exotic-subdeps=false` missing from `app/.npmrc` | Verify `.npmrc` has the line; if lost, re-add and reinstall |
| `pnpm create electron-app` fails with exotic subdep error | pnpm dlx reads global config, not project `.npmrc` | Use `npm create electron-app@latest` for the initial scaffold only; switch to pnpm afterwards |
| TypeScript errors in `node_modules/@types/node` | TypeScript version too old for `@types/node` v24 (requires TS 5+) | `pnpm add -D typescript@5` |
| `@vitejs/plugin-react` install conflict | Latest `@vitejs/plugin-react` (v6+) requires Vite 8; project uses Vite 5 | `pnpm add -D @vitejs/plugin-react@4` |
| `ReferenceError: __vite_ssr_exportName__ is not defined` on `pnpm test` | Vitest 2.x pulled a nested Vite 8 (rolldown/oxc) incompatible with its SSR transform | Ensure `overrides: { vite: ^5.4.21 }` is in `pnpm-workspace.yaml` (NOT `package.json` — pnpm 11.5 ignores it there), then `rm -rf node_modules && pnpm install` to prune the stale nested copy |
| `Cannot find package 'tinyglobby'` on `pnpm test` | hoisted linker didn't bring this transitive dep of Vitest's Vite | `pnpm add -D tinyglobby` |
| Electron window doesn't open, log stops after Vite builds | Electron binary not yet in `~/.cache/electron` for this version | Wait — first run downloads ~100 MB; subsequent runs use cache |
| `pnpm config get node-linker` returns `undefined` even with `.npmrc` set | `nodeLinker` must be in `pnpm-workspace.yaml`, not `.npmrc` | Move the setting to `pnpm-workspace.yaml` |
| `node_modules/.bin/electron-forge: Permission denied` on `pnpm package` | The local pnpm store holds `@electron-forge/cli`'s bin file without its execute bit. The published files are mode 0644, and pnpm normally sets the bit when it links the bin. A fresh store, as in CI, installs it 0755 | Confirm with `stat -c %A "$(readlink -f node_modules/.bin/electron-forge)"`. Reinstall from a clean store, e.g. `rm -rf node_modules && pnpm install --frozen-lockfile --store-dir <empty dir>`. Do not `chmod` the store copy without understanding why it lost the bit |

---

## Logs

```bash
# Dev server output goes directly to terminal.
# For background runs:
pnpm start > /tmp/vermilian.log 2>&1 &
tail -f /tmp/vermilian.log
```

---

## Maintenance Notes

- **Last game-day test:** 2026-05-22 — window launched on Fedora 42 KDE (Electron 42, pnpm 11)
- **Next scheduled review:** When upgrading Electron or pnpm major versions
- **Known drift risks:**
  - pnpm major upgrades may change how `node-linker` and `block-exotic-subdeps` are configured
  - electron-forge upgrades sometimes change the pnpm compatibility requirements
  - `@types/node` upgrades may require a TypeScript version bump

## pnpm + electron-forge compatibility notes

electron-forge 7 had three pnpm 11 requirements that are not obvious from the error messages alone. They were kept unchanged for electron-forge 8 (VERM-55), and the build works with them in place:

| Setting | File | Value | Why |
| --- | --- | --- | --- |
| `block-exotic-subdeps` | `app/.npmrc` | `false` | `@electron/rebuild` has a git-URL subdependency (`@electron/node-gyp`) that pnpm 11 blocks by default |
| `nodeLinker` | `app/pnpm-workspace.yaml` | `hoisted` | electron-forge requires flat `node_modules`; pnpm 11's default isolated linker breaks module resolution at runtime |
| `allowBuilds.esbuild` / `allowBuilds.electron-winstaller` | `app/pnpm-workspace.yaml` | `true` | pnpm 11 blocks install-time build scripts by default; both packages need them |

**Initial scaffold must use npm**, not pnpm. `pnpm dlx` fails with the exotic-subdep error because `.npmrc` is not in scope during dlx resolution. After the first `npm create electron-app`, all ongoing development uses `pnpm`.
