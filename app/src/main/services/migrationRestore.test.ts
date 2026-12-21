// Harness (AI-151) for Restore to before migration (VERM-253, ADR-0015 D10):
// a real move from a real migration source over real databases, then the
// restore, with every restored file compared byte for byte with the source.
// Fictional values only.

import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { RESTORE_ORDER } from '../../shared/migrationRestore';
import {
  cancelMigrationRestore,
  dismissMigrationRestoreResult,
  DISPLACED_MANIFEST_FILE,
  migrationRestoreState,
  previewMigrationRestore,
  requestMigrationRestore,
  RESTORE_DIRNAME,
  RESTORE_KILL_POINTS,
  runMigrationRestore,
  SimulatedCrash,
  type RestoreKillPoint,
} from './migrationRestore';
import { changeAfterMove, confirmRestore, moveProfile, openComputer, rehearseRestore, restoredFiles, sha256File } from './migrationRestoreRehearsal';
import { openRunwayDb } from './runwayDb';
import { seedOperation, tempDataDir } from './stateTestFixtures';

const OP = '11111111-2222-4333-8444-555555555555';
const OP2 = '11111111-2222-4333-8444-666666666666';
const CACHE = JSON.stringify({ workspaces: [{ id: 'ws-a', name: 'From before the move', order: 0, folders: [] }] });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function profile(opts: { mode?: 'legacy' | 'per-workspace'; cache?: string | null; runway?: boolean } = {}): string {
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  if ((opts.mode ?? 'per-workspace') === 'per-workspace') {
    writeFileSync(join(dataDir, 'workspace-storage.json'), JSON.stringify({ schema: 1, mode: 'per-workspace', generation: 'gen-12345678', changedAt: null, backupFile: null }), { mode: 0o600 });
  }
  writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-a' }), { mode: 0o600 });
  writeFileSync(join(dataDir, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://yt.example', theme: 'dark' }), { mode: 0o600 });
  const cache = opts.cache === undefined ? CACHE : opts.cache;
  if (cache !== null) writeFileSync(join(dataDir, 'workspace-config.json'), cache, { mode: 0o600 });
  if (opts.runway !== false) {
    const db = openRunwayDb(join(dataDir, 'runway-metadata.sqlite'));
    const at = '2026-12-01T00:00:00.000Z';
    const insert = db.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES (?, ?, 'note', ?, 0, ?, ?, ?)");
    insert.run('ws-a', 'note:1', 1, 'first', at, at);
    insert.run('ws-b', 'note:2', 1, 'second', at, at);
    db.close();
  }
  return dataDir;
}

/** Moved, then changed as later use and an older build would. */
async function moved(opts: Parameters<typeof profile>[0] = {}) {
  const dataDir = profile(opts);
  const m = await moveProfile(dataDir, OP);
  changeAfterMove(dataDir);
  return { dataDir, sourceDir: m.sourceDir, source: restoredFiles(m.sourceDir) };
}

async function preview(dataDir: string, timerRunning = false) {
  const c = await openComputer(dataDir);
  try {
    return await previewMigrationRestore({ ...c.restore, timerRunning });
  } finally {
    c.close();
  }
}

async function refusalsOf(dataDir: string, timerRunning = false): Promise<string> {
  const p = await preview(dataDir, timerRunning);
  if (p.ok) throw new Error('not refused');
  return p.refusals.join(' ');
}

const cachePath = (d: string) => join(d, 'workspace-config.json');
const mode = (d: string) => (existsSync(join(d, 'workspace-storage.json')) ? (JSON.parse(readFileSync(join(d, 'workspace-storage.json'), 'utf8')) as { mode: string }).mode : null);
const crashAt = (point: RestoreKillPoint) => (p: RestoreKillPoint) => {
  if (p === point) throw new SimulatedCrash(p);
};
const failAt = (point: RestoreKillPoint) => (p: RestoreKillPoint) => {
  if (p === point) throw new Error(`fault at ${p}`);
};
const displacedDirs = (d: string) => readdirSync(join(d, RESTORE_DIRNAME)).filter((n) => n.startsWith('displaced-'));

describe('Restore to before migration (VERM-253)', () => {
  for (const storage of ['legacy', 'per-workspace'] as const) {
    for (const cache of ['present', 'absent'] as const) {
      it(`${storage}, legacy cache ${cache}: every file is byte-identical to the source, the databases hold what they held, and the replaced data is kept`, async () => {
        const dataDir = profile({ mode: storage, cache: cache === 'present' ? CACHE : null });
        const s = await rehearseRestore(dataDir, OP);
        expect(s).toMatchObject({ pass: true, outcome: 'restored', opensAfterwards: true, workspaces: 2 });
        expect(s.files.map((f) => f.identical)).toEqual(RESTORE_ORDER.map(() => true));
        expect(existsSync(cachePath(dataDir))).toBe(cache === 'present');
        if (cache === 'present') expect(readFileSync(cachePath(dataDir), 'utf8')).toBe(CACHE);
        expect(mode(dataDir)).toBe(storage === 'legacy' ? null : 'per-workspace');
        expect(readdirSync(join(dataDir, RESTORE_DIRNAME)).sort()).toEqual([...displacedDirs(dataDir), 'result.json']);
        // Moving again afterwards works: the restored state database holds no trace of the first move.
        await moveProfile(dataDir, OP2, new Date(Date.now() + 5_000));
        expect(mode(dataDir)).toBe('machine-local');
      });
    }
  }

  it('a profile that never had a Runway database gets none back', async () => {
    const dataDir = profile({ runway: false });
    const s = await rehearseRestore(dataDir, OP);
    expect(s.pass).toBe(true);
    expect(existsSync(join(dataDir, 'runway-metadata.sqlite'))).toBe(false);
  });

  it('keeps recorded permissions and private evidence', async () => {
    const dataDir = profile();
    chmodSync(join(dataDir, 'app-config.json'), 0o640);
    await rehearseRestore(dataDir, OP);
    expect(statSync(join(dataDir, 'app-config.json')).mode & 0o777).toBe(0o640);
    const [d] = displacedDirs(dataDir);
    expect(statSync(join(dataDir, RESTORE_DIRNAME)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, RESTORE_DIRNAME, d)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, RESTORE_DIRNAME, d, 'app-config.json')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dataDir, RESTORE_DIRNAME, d, DISPLACED_MANIFEST_FILE))).toBe(true);
  });

  it('leaves no WAL, journal or shared-memory file of the replaced databases beside the restored ones, and keeps the first two', async () => {
    const { dataDir, source } = await moved();
    await confirmRestore(dataDir);
    for (const s of ['wal', 'shm']) writeFileSync(join(dataDir, `runway-metadata.sqlite-${s}`), `stale ${s}`);
    const run = runMigrationRestore(dataDir);
    if (run.state !== 'done') throw new Error(run.state);
    expect(run.result.outcome).toBe('restored');
    expect(restoredFiles(dataDir)).toEqual(source);
    expect(readdirSync(dataDir).filter((n) => /-(wal|shm|journal)$/.test(n))).toEqual([]);
    expect(readFileSync(join(run.result.displacedDir as string, 'runway-metadata.sqlite-wal'), 'utf8')).toBe('stale wal');
  });

  it('the preview changes nothing and names what goes back and what is removed', async () => {
    const { dataDir } = await moved({ cache: null });
    const before = restoredFiles(dataDir);
    const p = await preview(dataDir);
    if (!p.ok) throw new Error(p.refusals.join());
    expect(p.preview.storageMode).toBe('per-workspace');
    expect(p.preview.files).toEqual(RESTORE_ORDER.map((name) => ({ name, present: name !== 'workspace-config.json' })));
    expect(restoredFiles(dataDir)).toEqual(before);
    expect(existsSync(join(dataDir, RESTORE_DIRNAME))).toBe(false);
  });

  it('the confirmation is for exactly the preview; a request can be withdrawn, and then nothing runs', async () => {
    const { dataDir } = await moved();
    const c = await openComputer(dataDir);
    const p = await previewMigrationRestore(c.restore);
    if (!p.ok) throw new Error('refused');
    const stale = await requestMigrationRestore(c.restore, { ...p.preview, sealSha256: 'a'.repeat(64) }, new Date());
    expect(stale).toMatchObject({ ok: false, message: expect.stringContaining('changed since the preview') });
    expect(migrationRestoreState(dataDir)).toEqual({ state: 'none' });
    expect(await requestMigrationRestore(c.restore, p.preview, new Date())).toEqual({ ok: true });
    c.close();
    expect(migrationRestoreState(dataDir).state).toBe('pending');
    const before = restoredFiles(dataDir);
    cancelMigrationRestore(dataDir);
    expect(runMigrationRestore(dataDir)).toEqual({ state: 'none' });
    expect(restoredFiles(dataDir)).toEqual(before);
  });

  it('the result is reported until dismissed, and the displaced data outlives it', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    runMigrationRestore(dataDir);
    expect(migrationRestoreState(dataDir)).toMatchObject({ state: 'result', outcome: 'restored' });
    expect(runMigrationRestore(dataDir)).toEqual({ state: 'none' });
    dismissMigrationRestoreResult(dataDir);
    expect(migrationRestoreState(dataDir)).toEqual({ state: 'none' });
    expect(displacedDirs(dataDir)).toHaveLength(1);
  });
});

describe('legacy cache protection (Kevin, 2026-12-15)', () => {
  it('a cache an incompatible older build rewrote after the move never becomes active: the verified one is back, the rewritten one is evidence', async () => {
    const { dataDir, source } = await moved();
    const rewritten = readFileSync(cachePath(dataDir), 'utf8');
    expect(rewritten).toContain('written-by-an-older-build');
    await confirmRestore(dataDir);
    // The older build is started once more between the confirmation and the restart.
    writeFileSync(cachePath(dataDir), `${rewritten} `);
    const run = runMigrationRestore(dataDir);
    if (run.state !== 'done') throw new Error(run.state);
    expect(run.result.outcome).toBe('restored');
    expect(sha256File(cachePath(dataDir))).toBe(source['workspace-config.json']);
    expect(readFileSync(join(run.result.displacedDir as string, 'workspace-config.json'), 'utf8')).toBe(`${rewritten} `);
  });

  it('none existed before the move: the older build\'s cache is out of use and kept', async () => {
    const { dataDir } = await moved({ cache: null });
    await confirmRestore(dataDir);
    const run = runMigrationRestore(dataDir);
    if (run.state !== 'done') throw new Error(run.state);
    expect(existsSync(cachePath(dataDir))).toBe(false);
    expect(readFileSync(join(run.result.displacedDir as string, 'workspace-config.json'), 'utf8')).toContain('written-by-an-older-build');
    expect(run.result.message).toContain('none is in use now');
  });

  it('while anything is still being replaced, the computer is machine-local, so no build of this version reads the cache', async () => {
    const { dataDir, source } = await moved();
    await confirmRestore(dataDir);
    const seen: string[] = [];
    runMigrationRestore(dataDir, {
      at: (p) => {
        if (mode(dataDir) === 'machine-local') return;
        seen.push(p);
        expect(sha256File(cachePath(dataDir))).toBe(source['workspace-config.json']);
      },
    });
    expect(seen).toEqual(['after-workspace-storage.json', 'before-finish']);
  });

  it('a cache changed again before the commit point is caught: legacy storage is not entered', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    const before = restoredFiles(dataDir);
    const reached: string[] = [];
    const run = runMigrationRestore(dataDir, {
      at: (p) => {
        reached.push(p);
        if (p === 'after-vermilian-state.sqlite') writeFileSync(cachePath(dataDir), '{"workspaces":[]}');
      },
    });
    if (run.state !== 'done') throw new Error(run.state);
    expect(run.result).toMatchObject({ outcome: 'put-back', message: expect.stringContaining('workspace-config.json did not verify') });
    expect(reached).not.toContain('after-workspace-storage.json');
    expect(restoredFiles(dataDir)).toEqual(before);
    const kept = readdirSync(run.result.displacedDir as string).find((n) => n.startsWith('workspace-config.json.changed-during-restore-'));
    expect(kept && readFileSync(join(run.result.displacedDir as string, kept), 'utf8')).toBe('{"workspaces":[]}');
  });

  it.each([
    ['the cache is missing from the source', (s: string) => rmSync(join(s, 'workspace-config.json')), 'workspace-config.json is missing'],
    ['the cache in the source was changed', (s: string) => writeFileSync(join(s, 'workspace-config.json'), '{}'), 'workspace-config.json does not match its recorded SHA-256'],
    ['the source itself was resealed', (s: string) => writeFileSync(join(s, 'manifest.sha256'), `${'0'.repeat(64)}\n`), 'its seal is not the one the move recorded'],
  ])('refused when the evidence cannot be verified: %s', async (_name, damage, why) => {
    const { dataDir, sourceDir } = await moved();
    await confirmRestore(dataDir);
    damage(sourceDir);
    const before = restoredFiles(dataDir);
    // Found at the restart, and by a new preview.
    const run = runMigrationRestore(dataDir);
    expect(run).toMatchObject({ state: 'done', result: { outcome: 'refused', message: expect.stringContaining(why) } });
    expect(await refusalsOf(dataDir)).toContain(why);
    expect(restoredFiles(dataDir)).toEqual(before);
  });

  it('refused when a recorded absence is contradicted by a cache in the source', async () => {
    const { dataDir, sourceDir } = await moved({ cache: null });
    writeFileSync(join(sourceDir, 'workspace-config.json'), CACHE);
    expect(await refusalsOf(dataDir)).toContain('workspace-config.json is recorded as absent but is present');
  });
});

describe('refusals', () => {
  it.each([
    ['held', 'timer-recovery-0123456789abcdef.json'],
    ['claimed by a start that did not finish', 'timer-recovery-0123456789abcdef.claimed-99.json'],
  ])('a worklog that is %s refuses the preview and the restart, and is left alone', async (_n, file) => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    writeFileSync(join(dataDir, file), '{}');
    const before = restoredFiles(dataDir);
    expect(await refusalsOf(dataDir)).toContain('held or uncertain');
    expect(runMigrationRestore(dataDir)).toMatchObject({ state: 'done', result: { outcome: 'refused', message: expect.stringContaining('held or uncertain'), displacedDir: null } });
    expect(restoredFiles(dataDir)).toEqual(before);
    expect(existsSync(join(dataDir, file))).toBe(true);
    expect(migrationRestoreState(dataDir).state).toBe('result');
  });

  it('a running timer, in the window or on disk', async () => {
    const { dataDir } = await moved();
    expect(await refusalsOf(dataDir, true)).toContain('A timer is running');
    await confirmRestore(dataDir);
    writeFileSync(join(dataDir, 'timer-state.json'), '{}');
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'refused', message: expect.stringContaining('A timer is running') } });
  });

  it('another unfinished operation, also one that appeared after the confirmation', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    const db = new DatabaseSync(join(dataDir, 'vermilian-state.sqlite'));
    const { id } = db.prepare('SELECT installation_id AS id FROM installation').get() as { id: string };
    seedOperation(db, { id: OP2, installationId: id, status: 'unresolved' });
    db.close();
    expect(await refusalsOf(dataDir)).toContain('1 other operation(s) are unfinished (membership-add)');
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'refused', message: expect.stringContaining('membership-add') } });
    expect(displacedDirs(dataDir)).toEqual([]);
  });

  it('the move itself left unresolved after its commit point does not block the way back', async () => {
    const { dataDir, source } = await moved();
    const db = new DatabaseSync(join(dataDir, 'vermilian-state.sqlite'));
    // The interrupted-after-commit state, as rowChecksum would record it.
    const { rowChecksum } = await import('./stateDb');
    const row = db.prepare('SELECT * FROM operation WHERE operation_id = ?').get(OP) as Record<string, unknown>;
    row.status = 'applied-unverified';
    db.prepare('UPDATE operation SET status = ?, checksum = ? WHERE operation_id = ?').run('applied-unverified', rowChecksum('operation', row), OP);
    db.close();
    await confirmRestore(dataDir);
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'restored' } });
    expect(restoredFiles(dataDir)).toEqual(source);
  });

  it('a computer that has not moved has nothing to restore', async () => {
    const dataDir = profile();
    expect(await refusalsOf(dataDir)).toContain('have not moved to this computer');
  });

  it('a source from another installation, or a request copied to another one', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    writeFileSync(join(dataDir, 'vermilian-installation.json'), JSON.stringify({ installationId: OP2 }));
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'refused', message: expect.stringContaining('another installation') } });
  });
});

describe('interruption', () => {
  for (const point of RESTORE_KILL_POINTS) {
    it(`killed at ${point}: the next start finishes the restore, byte for byte`, async () => {
      const s = await rehearseRestore(profile(), OP, point);
      expect(s).toMatchObject({ pass: true, interruptedAt: point });
    });
  }

  for (const point of RESTORE_KILL_POINTS.filter((p) => !['before-displace', 'after-displace'].includes(p))) {
    it(`a failure at ${point}: the replaced data is put back, WAL included`, async () => {
      const { dataDir } = await moved();
      await confirmRestore(dataDir);
      // An uncheckpointed WAL is part of the current data.
      const db = new DatabaseSync(join(dataDir, 'vermilian-state.sqlite'));
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      db.exec("UPDATE installation SET installation_id = installation_id");
      const wal = join(dataDir, 'vermilian-state.sqlite-wal');
      const held = join(dataDir, 'held-wal');
      copyFileSync(wal, held);
      const main = readFileSync(join(dataDir, 'vermilian-state.sqlite'));
      db.close();
      writeFileSync(join(dataDir, 'vermilian-state.sqlite'), main);
      copyFileSync(held, wal);
      const before = { ...restoredFiles(dataDir), wal: sha256File(wal) };
      expect(before.wal).not.toBeNull();

      const run = runMigrationRestore(dataDir, { at: failAt(point) });
      expect(run).toMatchObject({ state: 'done', result: { outcome: 'put-back', message: expect.stringContaining(`fault at ${point}`) } });
      expect({ ...restoredFiles(dataDir), wal: sha256File(wal) }).toEqual(before);
      expect(mode(dataDir)).toBe('machine-local');
    });
  }

  it.each(['before-displace', 'after-displace'] as const)('a failure at %s: refused, nothing replaced and no copy left', async (point) => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    const before = restoredFiles(dataDir);
    expect(runMigrationRestore(dataDir, { at: failAt(point) })).toMatchObject({ result: { outcome: 'refused' } });
    expect(restoredFiles(dataDir)).toEqual(before);
    expect(displacedDirs(dataDir)).toEqual([]);
  });

  it('interrupted, then a worklog is held before the next start: the replaced data is put back instead', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    const before = restoredFiles(dataDir);
    expect(() => runMigrationRestore(dataDir, { at: crashAt('after-runway-metadata.sqlite') })).toThrow(SimulatedCrash);
    expect(restoredFiles(dataDir)).not.toEqual(before);
    writeFileSync(join(dataDir, 'timer-recovery-0123456789abcdef.json'), '{}');
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'put-back', message: expect.stringContaining('held or uncertain') } });
    expect(restoredFiles(dataDir)).toEqual(before);
  });

  it('interrupted while putting back: the next start finishes putting back', async () => {
    const { dataDir } = await moved();
    await confirmRestore(dataDir);
    const before = restoredFiles(dataDir);
    const at = (p: RestoreKillPoint) => {
      if (p === 'after-app-config.json') throw new Error('disk error');
      if (p === 'put-back') throw new SimulatedCrash(p);
    };
    expect(() => runMigrationRestore(dataDir, { at })).toThrow(SimulatedCrash);
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'put-back', message: expect.stringContaining('disk error') } });
    expect(restoredFiles(dataDir)).toEqual(before);
  });

  it('interrupted, and neither copy can be verified: nothing may open the data, and a repaired copy lets the next start finish', async () => {
    const { dataDir, source } = await moved();
    await confirmRestore(dataDir);
    expect(() => runMigrationRestore(dataDir, { at: crashAt('after-app-config.json') })).toThrow(SimulatedCrash);
    const kept = join(dataDir, RESTORE_DIRNAME, displacedDirs(dataDir)[0], 'app-config.json');
    const sourceCopy = join(dataDir, 'migration-sources', readdirSync(join(dataDir, 'migration-sources'))[0], 'app-config.json');
    const good = readFileSync(sourceCopy);
    const goodKept = readFileSync(kept);
    writeFileSync(kept, 'damaged');
    writeFileSync(sourceCopy, 'damaged');
    const partWay = restoredFiles(dataDir);
    const run = runMigrationRestore(dataDir);
    expect(run).toMatchObject({ state: 'blocked', message: expect.stringContaining('has not opened its data') });
    expect(runMigrationRestore(dataDir).state).toBe('blocked');
    expect(restoredFiles(dataDir)).toEqual(partWay); // no damaged copy was put in place
    writeFileSync(sourceCopy, good);
    writeFileSync(kept, goodKept);
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'put-back' } });
    // Confirmed again, it restores.
    await confirmRestore(dataDir, new Date(Date.now() + 5_000));
    expect(runMigrationRestore(dataDir)).toMatchObject({ result: { outcome: 'restored' } });
    expect(restoredFiles(dataDir)).toEqual(source);
  });

  it('a request that cannot be read blocks the start: how far it got is not known', () => {
    const dataDir = profile();
    mkdirSync(join(dataDir, RESTORE_DIRNAME));
    writeFileSync(join(dataDir, RESTORE_DIRNAME, 'request.json'), '{"schema": 1');
    expect(runMigrationRestore(dataDir)).toMatchObject({ state: 'blocked', message: expect.stringContaining('its record cannot be read') });
  });
});

// scripts/rehearse-migration-restore.sh: the same rehearsal on a throwaway
// copy of a copy Kevin made (VERM-253, human gate).
describe.runIf(process.env.VERMILIAN_REHEARSAL_DIR)('rehearsal on a copied profile', () => {
  const points: (RestoreKillPoint | null)[] = [null, 'after-app-config.json', 'after-vermilian-state.sqlite'];
  it.each(points)('restores every file byte for byte (interrupted at: %s)', async (point) => {
    const from = process.env.VERMILIAN_REHEARSAL_DIR as string;
    const work = join(from, `run-${point ?? 'uninterrupted'}`);
    const s = await rehearseRestore(work, OP, point);
    writeFileSync(join(process.env.VERMILIAN_REHEARSAL_EVIDENCE as string, `summary-${point ?? 'uninterrupted'}.json`), JSON.stringify(s, null, 2));
    expect(s.files.filter((f) => !f.identical || !f.displacedKept).map((f) => f.name)).toEqual([]);
    expect(s.pass).toBe(true);
  }, 300_000);
});
