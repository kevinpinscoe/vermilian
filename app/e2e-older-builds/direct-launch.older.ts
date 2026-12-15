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
//    in the private Xvfb display, on its own copy of that directory, and
//    asked to make configuration and Runway writes through its own API.
//
// Pass: every write is refused, and the checksums of the three files are
// unchanged afterwards (no reset, deletion, repair or reversion to writable
// legacy storage). Evidence for every build goes to the run's evidence
// directory (playwright.older-builds.config.ts), pass or fail.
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
import { DATA_BUILD, machineLocalStorageState } from '../src/shared/storageActivation';

test.describe.configure({ mode: 'serial' });

const EVIDENCE = process.env.VERMILIAN_OLDER_BUILDS_EVIDENCE!;
const VERSIONS = (process.env.VERMILIAN_OLDER_BUILDS ?? '1.9.0 1.8.2').split(/\s+/).filter(Boolean);
const SEED_VERSION = VERSIONS[0];
const GUARDED = ['workspace-storage.json', 'runway-metadata.sqlite', 'vermilian-state.sqlite'] as const;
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
const checksums = (dir: string) => Object.fromEntries(GUARDED.map((f) => [f, fs.existsSync(path.join(dir, f)) ? sha256(path.join(dir, f)) : null]));
const userVersion = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
};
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
    checksums: checksums(migrated),
  });
  expect(minimum).toBe(DATA_BUILD);
});

for (const version of VERSIONS) {
  test(`v${version} launched directly on migrated data refuses every write and changes none of the three files`, async () => {
    const dir = newProfileDir();
    fs.cpSync(migrated, dir, { recursive: true });
    const before = checksums(dir);
    for (const f of GUARDED) expect(before[f], f).not.toBeNull();

    const cache = path.join(dir, 'workspace-config.json');
    const cacheBefore = fs.existsSync(cache) ? sha256(cache) : null;
    const results: Record<string, unknown> = {};
    const { app, page } = await launchBuild(builds.get(version)!, dir);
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
      await page.screenshot({ path: path.join(EVIDENCE, `v${version}-window.png`) }).catch(() => undefined);
    } finally {
      await closeBuild(app, page);
    }
    const after = checksums(dir);
    const cacheAfter = fs.existsSync(cache) ? sha256(cache) : null;
    writeEvidence(`v${version}.json`, {
      version,
      before,
      after,
      unchanged: GUARDED.every((f) => before[f] === after[f]),
      residual: { legacyCacheWorkspaceConfigJson: { before: cacheBefore, after: cacheAfter, changed: cacheBefore !== cacheAfter } },
      results,
    });

    // Every refusal observed.
    expect(results.storageStatus).toMatchObject({ localCorrupt: true, guard: { allowed: false, reason: 'local-state-corrupt' } });
    expect(results.activate).toMatchObject({ ok: false, reason: 'local-state-corrupt' });
    expect(results.returnToLegacy).toMatchObject({ ok: false, reason: 'local-state-corrupt' });
    for (const k of ['runwayList', 'runwayAddSection', 'runwayAddNote', 'runwayAddIssue']) {
      expect(results[k], k).toMatchObject({ ok: false, error: expect.stringMatching(/schema v3 is newer than this version of Vermilian supports/) });
    }
    // No reset, deletion, repair or reversion to writable legacy storage.
    expect(after).toEqual(before);
    expect(userVersion(path.join(dir, 'runway-metadata.sqlite'))).toBe(RUNWAY_SCHEMA_VERSION);
  });
}
