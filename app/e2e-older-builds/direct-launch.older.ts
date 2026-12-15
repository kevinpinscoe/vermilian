// Direct launch of released older builds against migrated data (VERM-249,
// ADR-0015 D10, R1: decisions R-a and R-f; AI-151 harness).
//
// 1. The released v1.9.0 build creates its own data on a fresh profile (a
//    Runway section, so runway-metadata.sqlite is written at its schema 2).
// 2. This build's code migrates that directory as the M5 migration will
//    leave it: Runway schema 3 through its verified pre-migration copy, a
//    schema-4 state database with this build's minimum build recorded, and
//    workspace-storage.json schema 2, mode machine-local, with minimum_build.
// 3. Each released build under test (default 1.9.0 and 1.8.2) is launched,
//    in the private Xvfb display, on its own copy of that directory, twice:
//    once with the databases checkpointed, and once with changes held only in
//    an uncheckpointed WAL in the state database, the one that runs in WAL
//    mode (as a computer that stopped before a checkpoint would leave it),
//    and asked to make configuration and Runway writes through
//    its own API.
//
// Pass: every write is refused with its explicit compatibility refusal (no
// crash, no failed start-up, no unrelated error), and dataIntegrity.ts finds
// no modification: the protected files (workspace-storage.json, both
// databases, their -wal and -journal, and their backup directories) are
// byte-identical and the same files, and both databases' logical contents
// are unchanged. Transient -shm files are reported apart. Negative controls
// on the same migrated data show the check sees a WAL-only and a logical
// change. Evidence for every build goes to the run's evidence directory
// (playwright.older-builds.config.ts), pass or fail.
//
// What this does not test, by design: the older builds' tracker writes
// (worklogs, fields, comments). Schema guards cannot stop those (RUNBOOK).

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { launchElectron } from '../e2e/helpers/electronLaunch';
import { newProfileDir } from '../e2e/helpers/profiles';
import { openRunwayDb, RUNWAY_SCHEMA_VERSION } from '../src/main/services/runwayDb';
import { openStateDb, readMinimumBuild, recordMinimumBuildIn, STATE_SCHEMA_VERSION } from '../src/main/services/stateDb';
import { inImmediateTransaction } from '../src/main/services/sqliteStore';
import { walOnlyChange } from '../src/main/services/stateTestFixtures';
import { DATA_BUILD, machineLocalStorageState } from '../src/shared/storageActivation';
import { compare, logicalContents, snapshot, type Comparison } from './dataIntegrity';

test.describe.configure({ mode: 'serial' });

const EVIDENCE = process.env.VERMILIAN_OLDER_BUILDS_EVIDENCE!;
const VERSIONS = (process.env.VERMILIAN_OLDER_BUILDS ?? '1.9.0 1.8.2').split(/\s+/).filter(Boolean);
const SEED_VERSION = VERSIONS[0];
const ELECTRON_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-software-rasterizer', '--disable-gpu-compositing', '--in-process-gpu'];

/** version -> executable, fetched and checksum-verified from the GitHub releases. */
function fetchBuilds(): Map<string, string> {
  const out = execFileSync('bash', [path.join(__dirname, 'fetch-older-builds.sh'), ...VERSIONS], { encoding: 'utf8' });
  const builds = new Map<string, string>();
  for (const line of out.trim().split('\n')) {
    const [version, exe] = line.split(' ');
    builds.set(version, exe);
  }
  return builds;
}

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// Read from a private copy: a connection to the file itself would create side files beside it.
const userVersion = (file: string) => logicalContents(file).userVersion;
function writeEvidence(name: string, value: unknown): void {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(value, null, 2) + '\n');
}

async function launchBuild(exe: string, userDataDir: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchElectron({
    executablePath: exe,
    args: [`--user-data-dir=${userDataDir}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1' },
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof (window as never as { vermilian?: unknown }).vermilian === 'object', null, { timeout: 60_000 });
  return { app, page };
}

async function closeBuild(app: ElectronApplication, page: Page): Promise<void> {
  // Not awaited: the process may exit before the call can answer (unsaved-changes prompt, VERM-123).
  void page.evaluate(() => (window as never as { vermilian: { quitProceed(c: string): Promise<void> } }).vermilian.quitProceed('discard')).catch(() => undefined);
  await app.close();
}

/** Calls window.vermilian[method](...args) in the older build, capturing a rejection as { threw }. */
async function call(page: Page, method: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(
    async ([m, a]) => {
      try {
        const api = (window as never as { vermilian: Record<string, (...x: unknown[]) => Promise<unknown>> }).vermilian;
        if (typeof api[m] !== 'function') return { missing: m };
        return (await api[m](...a)) ?? { resolved: 'undefined' };
      } catch (e) {
        return { threw: String((e as Error)?.message ?? e) };
      }
    },
    [method, args] as const,
  );
}

let builds: Map<string, string>;
let migrated: string;
let workspaceId: string;

test('fetch the released builds and verify their checksums', () => {
  builds = fetchBuilds();
  for (const v of VERSIONS) expect(builds.get(v), `build ${v}`).toBeTruthy();
  writeEvidence('builds.json', Object.fromEntries([...builds].map(([v, exe]) => [v, { exe, verified: fs.readFileSync(path.join(exe.split('/squashfs-root/')[0], 'verified.sha256'), 'utf8').trim() }])));
});

test(`v${SEED_VERSION} writes its own data, which this build migrates`, async () => {
  migrated = newProfileDir();
  const { app, page } = await launchBuild(builds.get(SEED_VERSION)!, migrated);
  try {
    await expect.poll(async () => ((await call(page, 'getWorkspaceConfig')) as { workspaces?: { id: string }[] } | null)?.workspaces?.length ?? 0).toBeGreaterThan(0);
    const config = (await call(page, 'getWorkspaceConfig')) as { workspaces: { id: string }[] };
    workspaceId = config.workspaces[0].id;
    const added = await call(page, 'runwayItemsAddSection', { workspaceId, text: 'R1 harness section (written by the older build)' });
    expect(added).toMatchObject({ ok: true });
  } finally {
    await closeBuild(app, page);
  }
  const runway = path.join(migrated, 'runway-metadata.sqlite');
  const before = userVersion(runway);
  expect(before).toBe(2);

  // Runway schema 3 through the verified pre-migration copy (R-a).
  const db = openRunwayDb(runway);
  db.close();
  const copies = fs.readdirSync(path.join(migrated, 'runway-backups'));
  expect(userVersion(runway)).toBe(RUNWAY_SCHEMA_VERSION);
  expect(copies.length).toBeGreaterThan(0);

  // The state database at the current schema with this build's minimum recorded.
  const opened = openStateDb(migrated);
  if (opened.kind !== 'ready') throw new Error(`state database not ready: ${opened.kind}`);
  inImmediateTransaction(opened.db, () => recordMinimumBuildIn(opened.db, DATA_BUILD, new Date()));
  const minimum = readMinimumBuild(opened.db);
  opened.db.close();

  // The commit point's workspace-storage.json (R-f).
  fs.writeFileSync(path.join(migrated, 'workspace-storage.json'), JSON.stringify(machineLocalStorageState('op-r1-harness', new Date().toISOString()), null, 2));

  writeEvidence('migrated.json', {
    seededBy: SEED_VERSION,
    workspaceId,
    runway: { before, after: userVersion(runway), preMigrationCopies: copies },
    state: { schema: userVersion(path.join(migrated, 'vermilian-state.sqlite')), expected: STATE_SCHEMA_VERSION, minimumBuild: minimum },
    workspaceStorage: JSON.parse(fs.readFileSync(path.join(migrated, 'workspace-storage.json'), 'utf8')),
    snapshot: snapshot(migrated),
  });
  expect(minimum).toBe(DATA_BUILD);
});

/** A copy of the migrated data; with `wal`, a change held only in each database's uncheckpointed WAL. */
function profileCopy(wal: boolean): string {
  const dir = newProfileDir();
  fs.cpSync(migrated, dir, { recursive: true });
  if (wal) {
    // Only the state database runs in WAL mode (applyConnectionSettings); the
    // Runway database keeps SQLite's rollback journal, so it never has a WAL
    // on real data, and converting it here would test a state that cannot
    // occur. (Forced into WAL mode, v1.9.0 checkpoints it: it opens the Runway
    // file read-write before reading its schema. RUNBOOK, VERM-249.)
    walOnlyChange(path.join(dir, 'vermilian-state.sqlite'), 'UPDATE compatibility SET recorded_at = ?', new Date().toISOString());
    if (!(fs.statSync(path.join(dir, 'vermilian-state.sqlite-wal')).size > 0)) throw new Error('no WAL-only change in the state database');
  }
  return dir;
}

test('negative controls: the check sees a WAL-only and a logical change to the migrated data', () => {
  const controls: Record<string, Comparison> = {};
  const walDir = profileCopy(false);
  // The migrated Runway database uses a rollback journal: switching it to WAL
  // rewrites its header, so that happens before the baseline is taken.
  const toWal = new DatabaseSync(path.join(walDir, 'runway-metadata.sqlite'));
  toWal.exec('PRAGMA journal_mode = WAL');
  toWal.close();
  const before = snapshot(walDir);
  walOnlyChange(path.join(walDir, 'runway-metadata.sqlite'), "UPDATE runway_item SET text = 'tampered' WHERE kind = 'section'");
  controls.walOnly = compare(before, snapshot(walDir));

  const logicalDir = profileCopy(false);
  const before2 = snapshot(logicalDir);
  const db = new DatabaseSync(path.join(logicalDir, 'vermilian-state.sqlite'));
  db.prepare('UPDATE compatibility SET recorded_at = ?').run('2030-01-01T00:00:00.000Z');
  db.close();
  controls.logical = compare(before2, snapshot(logicalDir));
  writeEvidence('negative-controls.json', controls);

  expect(controls.walOnly.modifications).toEqual(expect.arrayContaining([expect.stringMatching(/^created runway-metadata\.sqlite-wal/), 'logical change in runway-metadata.sqlite: table:runway_item']));
  expect(controls.walOnly.modifications).not.toContain('changed runway-metadata.sqlite');
  expect(controls.logical.modifications).toEqual(['changed vermilian-state.sqlite', 'logical change in vermilian-state.sqlite: table:compatibility']);
});

for (const version of VERSIONS) {
  for (const wal of [false, true]) {
    test(`v${version} launched directly on migrated data${wal ? ' with an uncheckpointed state WAL' : ''} refuses every write and changes no protected data`, async () => {
      const dir = profileCopy(wal);
      const before = snapshot(dir);
      const cache = path.join(dir, 'workspace-config.json');
      const cacheBefore = fs.existsSync(cache) ? sha256(cache) : null;
      const results: Record<string, unknown> = {};
      const failures: string[] = [];
      const { app, page } = await launchBuild(builds.get(version)!, dir);
      const proc = app.process();
      proc.on('exit', (code, signal) => failures.push(`main process exited (code ${code}, signal ${signal})`));
      page.on('crash', () => failures.push('renderer crashed'));
      page.on('pageerror', (e) => failures.push(`renderer error: ${e.message}`));
      try {
        // Configuration (R-f): the storage guard reads the schema-2 file as corrupt and refuses.
        results.storageStatus = await call(page, 'getStorageStatus');
        results.activate = await call(page, 'activateWorkspaceStorage', { confirmed: true });
        results.returnToLegacy = await call(page, 'returnToLegacyStorage', { confirmed: true });
        // A layout save: the older build updates its local cache (workspace-config.json)
        // and schedules the shared-article write, which its storage guard refuses
        // when it runs ('storage-blocked'). Observed, not inferred from ok: true.
        await page.evaluate(() => {
          const w = window as never as { __sync: unknown[]; vermilian: { onSyncStatus(cb: (s: unknown) => void): void } };
          w.__sync = [];
          w.vermilian.onSyncStatus((s) => w.__sync.push(s));
        });
        const config = (await call(page, 'getWorkspaceConfig')) as { workspaces: { name: string }[] } | null;
        expect(config?.workspaces?.length ?? 0).toBeGreaterThan(0);
        const edited = { ...config!, workspaces: config!.workspaces.map((w, i) => (i === 0 ? { ...w, name: `${w.name} (older build edit)` } : w)) };
        results.saveWorkspaceConfig = await call(page, 'saveWorkspaceConfig', edited, config);
        await expect
          .poll(() => page.evaluate(() => (window as never as { __sync: { kind: string }[] }).__sync.map((x) => x.kind)), { timeout: 15_000 })
          .toContain('storage-blocked');
        results.syncStatuses = await page.evaluate(() => (window as never as { __sync: unknown[] }).__sync);
        // Runway (R-a): schema 3 is refused as newer-schema, never reset or repaired.
        results.runwayList = await call(page, 'runwayItemsList', { workspaceId });
        results.runwayAddSection = await call(page, 'runwayItemsAddSection', { workspaceId, text: 'must be refused' });
        results.runwayAddNote = await call(page, 'runwayItemsAddNote', { workspaceId, text: 'must be refused' });
        results.runwayAddIssue = await call(page, 'runwayItemsAddIssue', { workspaceId, issueId: 'yt:TEST-1' });
        // Not a Runway database write: Focus and Why now are tracker fields, which
        // no schema guard can stop (recorded, see the RUNBOOK limit).
        results.trackerFieldWrite = await call(page, 'runwayUpdate', { workspaceId, issueId: 'yt:TEST-1', patch: { focus: true } });
        // Still running and responsive after every refusal: no crash, no failed start-up.
        results.stillResponsive = await page.evaluate(() => typeof (window as never as { vermilian?: unknown }).vermilian === 'object');
        results.processRunning = proc.exitCode === null && proc.signalCode === null;
        await page.screenshot({ path: path.join(EVIDENCE, `v${version}${wal ? '-wal' : ''}-window.png`) }).catch(() => undefined);
      } finally {
        await closeBuild(app, page);
      }
      const after = snapshot(dir);
      const integrity = compare(before, after);
      const cacheAfter = fs.existsSync(cache) ? sha256(cache) : null;
      writeEvidence(`v${version}${wal ? '-wal' : ''}.json`, {
        version,
        uncheckpointedWal: wal,
        integrity,
        before,
        after,
        failures,
        residual: { legacyCacheWorkspaceConfigJson: { before: cacheBefore, after: cacheAfter, changed: cacheBefore !== cacheAfter } },
        results,
      });

      // Explicit compatibility refusals, nothing else.
      expect(failures.filter((f) => !f.startsWith('main process exited'))).toEqual([]);
      expect(results.stillResponsive).toBe(true);
      expect(results.processRunning).toBe(true);
      expect(results.storageStatus).toMatchObject({ localCorrupt: true, guard: { allowed: false, reason: 'local-state-corrupt' } });
      expect(results.activate).toMatchObject({ ok: false, reason: 'local-state-corrupt' });
      expect(results.returnToLegacy).toMatchObject({ ok: false, reason: 'local-state-corrupt' });
      for (const k of ['runwayList', 'runwayAddSection', 'runwayAddNote', 'runwayAddIssue']) {
        expect(results[k], k).toMatchObject({ ok: false, error: expect.stringMatching(/schema v3 is newer than this version of Vermilian supports/) });
      }
      // No modification, deletion, creation or replacement of protected data,
      // in the files, their persistent side files or their logical contents.
      expect(integrity.modifications).toEqual([]);
      expect(userVersion(path.join(dir, 'runway-metadata.sqlite'))).toBe(RUNWAY_SCHEMA_VERSION);
    });
  }
}
