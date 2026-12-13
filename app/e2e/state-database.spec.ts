/**
 * State database (VERM-175, ADR-0014 §4–§7) in the packaged app, isolated
 * (AI-165): every launch uses its own profile under the run's profile root and
 * the isolated display; nothing touches a real profile.
 *
 *   - a fresh profile gets `vermilian-state.sqlite` and its first daily backup;
 *   - a damaged header and a failed quick_check: the file is preserved in
 *     `state-damaged/<UTC>/`, left in place byte for byte, the store reports
 *     itself damaged, Runway edits are refused (fail closed) and reading
 *     continues;
 *   - demonstrated restoration: journal rows backed up by the app, a row then
 *     damaged, restored through the recovery dialog's own IPC path, and the
 *     journal and Runway editing work again;
 *   - a backup whose publication fails is never counted.
 *
 * Journal rows are seeded and inspected from the test with the same row
 * helpers the app uses; every backup and the restore are the app's own.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { publishStateBackup } from '../src/main/services/stateBackup';
import { readOperation, verifyJournalChecksums } from '../src/main/services/stateDb';
import { damageHeader, damagePage, seedOperation, tamperOperation } from '../src/main/services/stateTestFixtures';

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const stateDb = (dir: string) => path.join(dir, 'vermilian-state.sqlite');
const backupsOf = (dir: string) => (existsSync(path.join(dir, 'state-backups')) ? readdirSync(path.join(dir, 'state-backups')) : []);

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  return page;
}

const status = (page: Page) => page.evaluate(() => window.vermilian.stateStatus());

async function activeWorkspace(page: Page): Promise<string> {
  const ctx = await page.evaluate(() => window.vermilian.getActiveWorkspace());
  expect(ctx.workspaceId).not.toBe('');
  return ctx.workspaceId;
}

const addSection = (page: Page, workspaceId: string, text: string) =>
  page.evaluate(([ws, t]) => window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: t }), [workspaceId, text] as const);

/** Waits for the app's start-up maintenance to publish the day's backup. */
async function waitForDailyBackup(page: Page): Promise<string> {
  await expect
    .poll(async () => {
      const s = await status(page);
      return s.ok && s.result.state === 'ready' ? (s.result.lastBackup?.kind ?? null) : null;
    }, { timeout: 20_000 })
    .toBe('daily');
  const s = await status(page);
  return s.ok && s.result.state === 'ready' ? (s.result.lastBackup?.name ?? '') : '';
}

/** As withStateDb, for async work. */
async function withStateDbAsync<T>(dir: string, fn: (db: DatabaseSync, installationId: string) => Promise<T>): Promise<T> {
  const db = new DatabaseSync(stateDb(dir));
  try {
    const { installation_id } = db.prepare('SELECT installation_id FROM installation').get() as { installation_id: string };
    return await fn(db, installation_id);
  } finally {
    db.close();
  }
}

/** Opens the profile's state database in the test, runs `fn`, closes it. */
function withStateDb<T>(dir: string, fn: (db: DatabaseSync, installationId: string) => T): T {
  const db = new DatabaseSync(stateDb(dir));
  try {
    const { installation_id } = db.prepare('SELECT installation_id FROM installation').get() as { installation_id: string };
    return fn(db, installation_id);
  } finally {
    db.close();
  }
}

test.describe('State database (VERM-175)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('a fresh profile gets the state database and its first daily backup', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    const page = await ready(app);
    const s = await status(page);
    expect(s).toMatchObject({ ok: true, result: { state: 'ready', created: true } });
    const daily = await waitForDailyBackup(page);
    expect(backupsOf(dir)).toEqual([daily]);
    await app.close();
    app = undefined;
    withStateDb(dir, (db) => {
      expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: 0x56524d53 });
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    });
  });

  for (const [name, inflict, cause] of [
    ['a damaged header', (file: string) => damageHeader(file), 'not-a-database'],
    [
      'a failed quick_check',
      (file: string) => {
        damagePage(file, 10);
        damagePage(file, 11);
      },
      'integrity',
    ],
  ] as const) {
    test(`${name}: preserved and left in place, Runway edits refused, reading continues`, async () => {
      const dir = freshUserDataDir();
      app = await launchAppWithUserDataDir(dir);
      await ready(app);
      await app.close();
      app = undefined;
      // Enough journal rows to span many pages.
      withStateDb(dir, (db, id) => {
        for (let i = 0; i < 120; i++) seedOperation(db, { id: `op-${i}`, installationId: id, status: 'completed', padding: 400 });
      });
      inflict(stateDb(dir));
      const damagedSha = sha(stateDb(dir));

      app = await launchAppWithUserDataDir(dir);
      const page = await ready(app);
      const s = await status(page);
      expect(s).toMatchObject({ ok: true, result: { state: 'damaged', cause } });
      if (!s.ok || s.result.state !== 'damaged') return;
      expect(sha(path.join(s.result.preservedDir, 'vermilian-state.sqlite'))).toBe(damagedSha);
      expect(path.dirname(s.result.preservedDir)).toBe(path.join(dir, 'state-damaged'));

      const ws = await activeWorkspace(page);
      const refused = await addSection(page, ws, 'Refused while damaged');
      expect(refused).toMatchObject({ ok: false, code: 'state-unavailable' });
      const listed = await page.evaluate((w) => window.vermilian.runwayItemsList({ workspaceId: w }), ws);
      expect(listed).toMatchObject({ ok: true, items: [] });

      await app.close();
      app = undefined;
      expect(sha(stateDb(dir))).toBe(damagedSha); // never deleted, recreated or overwritten
    });
  }

  test('demonstrated restoration through the recovery path after a failed row checksum', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    await ready(app);
    await app.close();
    app = undefined;

    // Journal rows, then a new day's backup of them taken by the app itself.
    let before: ReturnType<typeof readOperation> = null;
    for (const name of backupsOf(dir)) rmSync(path.join(dir, 'state-backups', name));
    // A boundary backup taken while the operation is in flight, written with
    // the app's own publication code: the restore must turn it
    // applied-unverified (VERM-176).
    let boundaryName = '';
    await withStateDbAsync(dir, async (db, id) => {
      for (let i = 0; i < 40; i++) seedOperation(db, { id: `done-${i}`, installationId: id, status: 'completed' });
      seedOperation(db, { id: 'open-op', installationId: id, status: 'applying', steps: 3 });
      before = readOperation(db, 'open-op');
      boundaryName = (await publishStateBackup(db, { dir: path.join(dir, 'state-backups'), kind: 'boundary', installationId: id, operationId: 'open-op' })).name;
    });
    app = await launchAppWithUserDataDir(dir);
    await waitForDailyBackup(await ready(app));
    await app.close();
    app = undefined;

    // Start-up settled the interrupted operation from its records, before the
    // daily backup copied it; nothing was replayed.
    withStateDb(dir, (db) => {
      const settled = readOperation(db, 'open-op');
      expect(settled?.operation.status).toBe('applied-unverified');
      expect(settled?.events.at(-1)?.note).toMatch(/^interrupted: the outcome is not fully recorded/);
    });

    tamperOperation(stateDb(dir), 'done-3');
    const damagedSha = sha(stateDb(dir));

    app = await launchAppWithUserDataDir(dir);
    let page = await ready(app);
    expect(await status(page)).toMatchObject({ ok: true, result: { state: 'damaged', cause: 'journal-checksums' } });

    const candidates = await page.evaluate(() => window.vermilian.stateRecoveryCandidates());
    expect(candidates.ok).toBe(true);
    if (!candidates.ok) return;
    // The boundary backup (operation in flight) and the daily one (settled).
    expect(candidates.result).toHaveLength(2);
    expect(candidates.result.every((c) => c.verification.ok)).toBe(true);
    const boundary = candidates.result.find((c) => c.name === boundaryName);
    expect(boundary).toBeDefined();
    if (!boundary) return;

    const preview = await page.evaluate((p) => window.vermilian.stateRecoveryPreview({ path: p }), boundary.path);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.result.unfinishedOperations).toEqual([expect.objectContaining({ id: 'open-op', status: 'applying', becomes: 'applied-unverified' })]);
    expect(preview.result.foreign).toBe(false);

    // Nothing is applied without the exact confirmation.
    const wrong = await page.evaluate((t) => window.vermilian.stateRecoveryApply({ token: t, sha256: '0'.repeat(64), workspaceIds: [] }), preview.result.token);
    expect(wrong).toMatchObject({ ok: false, code: 'not-confirmed' });
    expect(await status(page)).toMatchObject({ ok: true, result: { state: 'damaged' } });

    const applied = await page.evaluate(
      (p) => window.vermilian.stateRecoveryApply({ token: p.token, sha256: p.backup.sha256, workspaceIds: [] }),
      preview.result,
    );
    expect(applied).toMatchObject({ ok: true, result: { destinationKept: { kind: 'preserved' }, markedAppliedUnverified: ['open-op'] } });
    expect(await status(page)).toMatchObject({ ok: true, result: { state: 'ready' } });

    // Runway editing works again.
    const ws = await activeWorkspace(page);
    expect(await addSection(page, ws, 'After the restore')).toMatchObject({ ok: true });
    await app.close();
    app = undefined;

    // The journal: rows and checksums intact, the interrupted operation awaiting reconciliation.
    withStateDb(dir, (db) => {
      expect(verifyJournalChecksums(db)).toEqual([]);
      const after = readOperation(db, 'open-op');
      expect(after?.steps).toEqual(before?.steps);
      expect(after?.operation.status).toBe('applied-unverified');
      // From the boundary backup: created applying, then turned applied-unverified by the restore.
      expect(after?.events.map((e) => [e.from_status, e.to_status])).toEqual([
        [null, 'applying'],
        ['applying', 'applied-unverified'],
      ]);
      expect(after?.events.at(-1)?.note).not.toMatch(/^interrupted:/);
      expect((db.prepare('SELECT count(*) AS n FROM operation').get() as { n: number }).n).toBe(41);
    });
    // The damaged file is kept.
    const kept = readdirSync(path.join(dir, 'state-damaged'));
    expect(kept).toHaveLength(1);
    expect(sha(path.join(dir, 'state-damaged', kept[0], 'vermilian-state.sqlite'))).toBe(damagedSha);

    // And the restored database opens cleanly on the next start.
    app = await launchAppWithUserDataDir(dir);
    page = await ready(app);
    expect(await status(page)).toMatchObject({ ok: true, result: { state: 'ready' } });
  });

  test('a backup whose publication fails is never counted', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir, { VERMILIAN_E2E_STATE_BACKUP_FAULT: 'fsync' });
    const page = await ready(app);
    await expect
      .poll(async () => {
        const s = await status(page);
        return s.ok && s.result.state === 'ready' ? (s.result.lastFailure ?? '') : '';
      }, { timeout: 20_000 })
      .toMatch(/daily backup: .*fsync/);
    expect(backupsOf(dir)).toEqual([]); // neither a published backup nor a temporary file
  });
});
