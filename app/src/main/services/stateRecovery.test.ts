// Regression tests for the VERM-175 correctness corrections (Kevin,
// 2026-12-12), on synthetic data in isolated temporary profiles:
//   A. an incompatible (newer-schema) database is refused by every recovery
//      entry point and left untouched, its side files included;
//   B. one exclusive recovery gate: concurrent confirmations, cancellation,
//      maintenance, backups and other writes cannot interleave;
//   C. a missing or zero-byte database on an installation that was already
//      initialized is lost data, never a new installation;
//   D. backup protection survives the restore of an older database and a
//      restart, and an incompatible or damaged backup never displaces a valid
//      protected copy;
//   E. a recovery reports success only once the replacement is durable and
//      reopened and verified; an unexpected synchronization failure is
//      reported, with the actual state and what was kept;
// and the additional safeguards: stale confirmations, journal damage found
// after start-up, missing locks, and checks a restore needs that do not exist.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => ({ onDirectory: null as ((dir: string) => void) | null }));
vi.mock('./stateFiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./stateFiles')>();
  return {
    ...actual,
    fsyncDirectory: (dir: string) => {
      if (sync.onDirectory) sync.onDirectory(dir);
      else actual.fsyncDirectory(dir);
    },
  };
});

// Runs while recovery keeps the destination: after the confirmation is
// revalidated, before the replacement (VERM-249 test 9).
const preserve = vi.hoisted(() => ({ before: null as (() => void) | null }));
vi.mock('./stateDb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./stateDb')>();
  return {
    ...actual,
    preserveOnce: (...args: Parameters<typeof actual.preserveOnce>) => {
      preserve.before?.();
      return actual.preserveOnce(...args);
    },
  };
});

import { listPublishedBackups } from './stateBackup';
import { STATE_DAMAGED_DIRNAME, STATE_INITIALIZED_FILENAME, readMinimumBuild, readOperation, recordMinimumBuildIn, statePaths } from './stateDb';
import { inImmediateTransaction } from './sqliteStore';
import { ApplicationWriteGate } from './applicationWriteGate';
import { machineLocalStorageState } from '../../shared/storageActivation';
import { type RestoreParticipant } from './stateRecovery';
import { StateStore } from './stateStore';
import { damageHeader, seedOperation, tamperOperation, tempDataDir, unconstrainCompatibility } from './stateTestFixtures';

const dirs: string[] = [];
const stores: StateStore[] = [];
beforeEach(() => {
  sync.onDirectory = null;
  preserve.before = null;
});
afterEach(() => {
  sync.onDirectory = null;
  preserve.before = null;
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newDir(): string {
  const d = tempDataDir();
  dirs.push(d);
  return d;
}

type Opts = Partial<ConstructorParameters<typeof StateStore>[0]>;

function store(dataDir: string, opts: Opts = {}): StateStore {
  const s = new StateStore({ dataDir, now: () => new Date('2026-12-12T10:00:00Z'), ...opts });
  stores.push(s);
  s.open();
  return s;
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const journal = (s: StateStore) => s.requireJournal('test');
const idOf = (s: StateStore) => (s.status() as { installationId: string }).installationId;

async function withBackup(dataDir: string, opts: Opts = {}) {
  const s = store(dataDir, opts);
  seedOperation(journal(s), { id: 'open-op', installationId: idOf(s), status: 'applying', workspaceId: 'ws-a', lock: true });
  const backup = await s.backupNow('daily');
  return { s, backup };
}

async function previewed(s: StateStore, path: string) {
  const p = await s.recovery.preview(path);
  return { p, confirm: { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w) => w.id) } };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('A. an incompatible database is never replaced or changed', () => {
  it('every recovery entry point refuses a newer-schema database, its uncheckpointed WAL included', async () => {
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir);
    s.close();
    const live = statePaths(dataDir).db;

    // A newer Vermilian's database, left with its schema change still in the WAL.
    const snapshot = join(newDir(), 'snap');
    mkdirSync(snapshot);
    const w = new DatabaseSync(live);
    w.exec('PRAGMA journal_mode = WAL');
    w.exec('PRAGMA wal_autocheckpoint = 0');
    w.exec('PRAGMA user_version = 7');
    for (const suffix of ['', '-wal', '-shm']) copyFileSync(live + suffix, join(snapshot, `f${suffix}`));
    w.close();
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(live + suffix, { force: true });
      copyFileSync(join(snapshot, `f${suffix}`), live + suffix);
    }
    const before = ['', '-wal'].map((suffix) => sha(live + suffix));

    expect(s.open()).toMatchObject({ state: 'unavailable', cause: 'newer-schema' });
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).rejects.toMatchObject({ code: 'incompatible' });
    await expect(s.recovery.salvage({ confirmed: true })).rejects.toMatchObject({ code: 'incompatible' });
    const { p, confirm } = await previewed(s, backup.path);
    expect(p.liveState).toBe('incompatible');
    expect(p.blockers.join()).toMatch(/newer version/);
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'incompatible' });

    expect(['', '-wal'].map((suffix) => sha(live + suffix))).toEqual(before);
    expect(existsSync(join(dataDir, STATE_DAMAGED_DIRNAME))).toBe(false);
    expect(() => journal(s)).toThrow(/unavailable/);
  });
});

describe('B. one exclusive recovery gate', () => {
  it('concurrent confirmations restore once; the second is refused and a cancellation waits', async () => {
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir);
    const { p, confirm } = await previewed(s, backup.path);
    const [a, b, c] = await Promise.allSettled([s.recovery.apply(p.token, confirm), s.recovery.apply(p.token, confirm), s.recovery.cancel()]);
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'no-preview' } });
    expect(c.status).toBe('fulfilled');
    expect(s.status().state).toBe('ready');
    expect(listPublishedBackups(statePaths(dataDir).backups).filter((e) => e.kind === 'pre-recovery')).toHaveLength(1);
  });

  it('while a recovery runs, writes and Runway edits are refused and maintenance, backups and previews wait', async () => {
    let hold: Promise<void> | null = null;
    let release = () => {};
    let entered = () => {};
    const inside = new Promise<void>((r) => (entered = r));
    const slow: RestoreParticipant = {
      name: 'slow',
      async inspect() {
        if (hold) {
          entered();
          await hold;
        }
        return {};
      },
    };
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir, { participants: [slow] });
    const { p, confirm } = await previewed(s, backup.path);
    hold = new Promise<void>((r) => (release = r));
    const applying = s.recovery.apply(p.token, confirm);
    await inside;

    expect(() => s.requireJournal('A membership change')).toThrow(/recovery of the state database is in progress/);
    expect(s.runwayEdit('ws-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/recovery/) });
    const done: string[] = [];
    const maintenance = s.maintenance().then(() => done.push('maintenance'));
    const boundary = s.backupNow('boundary').then(() => done.push('backup'));
    const replaced = s.recovery.preview(backup.path).then(() => done.push('preview'));
    await tick();
    expect(done).toEqual([]);

    release();
    await expect(applying).resolves.toMatchObject({ destinationKept: { kind: 'pre-recovery-backup' } });
    await Promise.all([maintenance, boundary, replaced]);
    expect(done.sort()).toEqual(['backup', 'maintenance', 'preview']);
    expect(s.runwayEdit('ws-b')).toEqual({ ok: true });
  });
});

describe('C. first initialization or lost data', () => {
  it('a missing database on an initialized installation is not recreated', async () => {
    const dataDir = newDir();
    const s = store(dataDir);
    expect(existsSync(join(dataDir, STATE_INITIALIZED_FILENAME))).toBe(true);
    s.close();
    const live = statePaths(dataDir).db;
    for (const suffix of ['', '-wal', '-shm']) rmSync(live + suffix, { force: true });
    expect(s.open()).toMatchObject({ state: 'unavailable', cause: 'missing-after-initialization' });
    expect(existsSync(live)).toBe(false);
    // Starting a new one is an explicit decision.
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).resolves.toEqual({ preservedDir: null });
    expect(s.status()).toMatchObject({ state: 'ready' });
  });

  it('a zero-byte database on an initialized installation is preserved and fails closed', async () => {
    const dataDir = newDir();
    const s = store(dataDir);
    s.close();
    const live = statePaths(dataDir).db;
    for (const suffix of ['-wal', '-shm']) rmSync(live + suffix, { force: true });
    writeFileSync(live, '');
    const status = s.open();
    expect(status).toMatchObject({ state: 'damaged', cause: 'empty-after-initialization' });
    expect(statSync(live).size).toBe(0);
    expect(existsSync(join((status as { preservedDir: string }).preservedDir, 'vermilian-state.sqlite'))).toBe(true);
    expect(() => journal(s)).toThrow(/damaged/);
  });

  it('a zero-byte file from an interrupted first start is a first initialization', () => {
    const dataDir = newDir();
    writeFileSync(statePaths(dataDir).db, '');
    const s = store(dataDir);
    expect(s.status()).toMatchObject({ state: 'ready', created: true });
    expect(existsSync(join(dataDir, STATE_INITIALIZED_FILENAME))).toBe(true);
  });
});

describe('D. backup protection across recovery and restart', () => {
  it('restoring an older database keeps the oldest and newest copies of an operation it no longer holds', async () => {
    const dataDir = newDir();
    let now = new Date('2026-09-01T10:00:00Z');
    const opts: Opts = { now: () => now };
    const s = store(dataDir, opts);
    const b0 = await s.backupNow('daily');
    now = new Date('2026-09-02T10:00:00Z');
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'pending' });
    const b1 = await s.backupNow('daily');
    now = new Date('2026-09-03T10:00:00Z');
    const { p, confirm } = await previewed(s, b0.path);
    const restored = await s.recovery.apply(p.token, confirm);
    const b2 = restored.destinationKept.path as string;
    expect(readOperation(journal(s), 'x')).toBeNull();

    now = new Date('2026-12-15T10:00:00Z'); // every backup above is past its retention
    const r = await s.maintenance();
    expect(r.protectedBackups).toEqual([b2.split('/').pop(), b1.name]);
    expect(r.removedBackups).toEqual([b0.name]);
    expect(existsSync(b1.path) && existsSync(b2)).toBe(true);

    // After a restart, still protected.
    s.close();
    const again = store(dataDir, opts);
    expect((await again.maintenance()).protectedBackups).toEqual([b2.split('/').pop(), b1.name]);
    expect(existsSync(b1.path) && existsSync(b2)).toBe(true);
  });

  it('an incompatible newer backup neither counts as the protected copy nor is removed', async () => {
    const dataDir = newDir();
    let now = new Date('2026-09-01T10:00:00Z');
    const s = store(dataDir, { now: () => now });
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'pending' });
    const valid = await s.backupNow('daily');
    now = new Date('2026-09-02T10:00:00Z');
    const newer = await s.backupNow('daily');
    const bump = new DatabaseSync(newer.path);
    bump.exec('PRAGMA user_version = 7');
    bump.close();
    // As after restoring a database that predates x: only the backups hold it.
    const db = journal(s);
    for (const t of ['operation_event', 'operation_step', 'operation']) db.prepare(`DELETE FROM ${t} WHERE operation_id = 'x'`).run();
    now = new Date('2026-12-15T10:00:00Z');
    const r = await s.maintenance();
    expect(r.protectedBackups).toEqual([valid.name]);
    expect(r.unverifiableBackups).toEqual([newer.name]);
    expect(existsSync(valid.path) && existsSync(newer.path)).toBe(true);
    expect(s.inventory()).toMatchObject({ unverifiable: [newer.name] });
  });
});

describe('E. a recovery succeeds only when verified', () => {
  async function damagedWithBackup(opts: Opts = {}) {
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir, opts);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'open-op');
    s.open();
    expect(s.status().state).toBe('damaged');
    return { dataDir, s, backup };
  }

  it('an unexpected directory sync failure is reported with the actual state and what was kept', async () => {
    const { s, backup } = await damagedWithBackup();
    const { p, confirm } = await previewed(s, backup.path);
    sync.onDirectory = () => {
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    };
    const err = await s.recovery.apply(p.token, confirm).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'replacement-failed' });
    expect((err as Error).message).toMatch(/replaced the state database, but the replacement could not be made durable: EIO/);
    expect((err as Error).message).toMatch(/now ready/);
    const kept = /Kept: (.+)\.$/.exec((err as Error).message)?.[1] as string;
    expect(existsSync(join(kept, 'vermilian-state.sqlite'))).toBe(true);
  });

  it('start new reports the same failure rather than success', async () => {
    const { s } = await damagedWithBackup();
    sync.onDirectory = () => {
      throw new Error('EIO');
    };
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).rejects.toMatchObject({ code: 'replacement-failed' });
  });

  it('on Windows the directory sync is not attempted (approved limitation)', async () => {
    const { s, backup } = await damagedWithBackup({ platform: 'win32' });
    const { p, confirm } = await previewed(s, backup.path);
    sync.onDirectory = () => {
      throw new Error('must not be called');
    };
    await expect(s.recovery.apply(p.token, confirm)).resolves.toMatchObject({ destinationKept: { kind: 'preserved' } });
  });

  it('a replacement that fails verification when reopened is not reported as success', async () => {
    const { dataDir, s, backup } = await damagedWithBackup();
    const preserved = (s.status() as { preservedDir: string }).preservedDir;
    const { p, confirm } = await previewed(s, backup.path);
    sync.onDirectory = () => damageHeader(statePaths(dataDir).db);
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({
      code: 'reopen-failed',
      message: expect.stringMatching(/did not pass verification when reopened; it is now damaged/),
    });
    expect(s.status().state).toBe('damaged');
    expect(existsSync(join(preserved, 'vermilian-state.sqlite'))).toBe(true);
  });
});

describe('stale confirmations', () => {
  it('a change to this computer\'s unfinished operations after the preview invalidates it', async () => {
    const { s, backup } = await withBackup(newDir());
    const { p, confirm } = await previewed(s, backup.path);
    seedOperation(journal(s), { id: 'new-op', installationId: idOf(s), status: 'pending' });
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'stale-preview' });
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'no-preview' });
  });

  it('a change to the workspaces or credential problems after the preview invalidates it', async () => {
    let workspaces = [{ id: 'ws-x', name: 'Home' }];
    const ws: RestoreParticipant = { name: 'workspaces', inspect: () => ({ workspaces }) };
    const { s, backup } = await withBackup(newDir(), { participants: [ws] });
    const { p, confirm } = await previewed(s, backup.path);
    workspaces = [{ id: 'ws-x', name: 'Home (renamed)' }];
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'stale-preview' });
  });
});

describe('fail closed after start-up', () => {
  it('journal damage found later turns the store damaged, whatever start-up found', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    expect(s.status().state).toBe('ready');
    tamperOperation(statePaths(dataDir).db, 'open-op');
    await expect(s.backupNow('boundary', 'open-op')).rejects.toThrow(/fails its checksum/);
    expect(s.status()).toMatchObject({ state: 'damaged', cause: 'journal-checksums' });
    expect(() => s.requireJournal('A repair')).toThrow(/damaged/);
    expect(s.runwayEdit('ws-a').ok).toBe(false);
    expect(existsSync(join(dataDir, STATE_DAMAGED_DIRNAME))).toBe(true);
  });

  it('an unfinished operation whose lock is missing still locks its workspace', () => {
    const s = store(newDir());
    seedOperation(journal(s), { id: 'unlocked', installationId: idOf(s), status: 'applying', workspaceId: 'ws-z' });
    expect(s.runwayEdit('ws-z')).toMatchObject({ ok: false, reason: expect.stringMatching(/missing or cannot be verified/) });
    expect(s.runwayEdit()).toMatchObject({ ok: false });
    expect(s.runwayEdit('ws-b')).toEqual({ ok: true });
  });
});

describe('checks a restore needs', () => {
  it('a required check that does not exist blocks the restore instead of passing it', async () => {
    const { s, backup } = await withBackup(newDir(), { requiredParticipants: ['timer-worklogs'] });
    const { p, confirm } = await previewed(s, backup.path);
    expect(p.blockers.join()).toMatch(/timer-worklogs check is not available/);
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'blocked' });
  });

  it('a backup holding data no check covers is refused', async () => {
    const { s, backup } = await withBackup(newDir());
    const extra = new DatabaseSync(backup.path);
    extra.exec('CREATE TABLE workspace_config (id TEXT)');
    extra.close();
    const { p, confirm } = await previewed(s, backup.path);
    expect(p.blockers.join()).toMatch(/no restore check covers yet \(workspace_config\)/);
    await expect(s.recovery.apply(p.token, confirm)).rejects.toMatchObject({ code: 'blocked' });
  });
});

describe('minimum-build compatibility through recovery (VERM-249 corrections)', () => {
  const at = new Date('2026-12-15T10:00:00Z');
  /** This computer's workspace-storage.json as a migration (VERM-252) leaves it, recording `minimum`. */
  const machineLocal = (dataDir: string, minimum: unknown) =>
    writeFileSync(join(dataDir, 'workspace-storage.json'), JSON.stringify({ ...machineLocalStorageState('op-1', at.toISOString()), minimum_build: minimum }));
  const raise = (s: StateStore, n: number) => inImmediateTransaction(journal(s), () => recordMinimumBuildIn(journal(s), n, at));
  const everyRecovery = async (s: StateStore, path: string) => {
    const outcomes: Record<string, unknown> = {};
    const p = await s.recovery.preview(path).catch((e) => e);
    if (p instanceof Error) outcomes.restore = (p as { code?: string }).code;
    else {
      outcomes.restoreBlockers = p.blockers;
      outcomes.restore = await s.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w: { id: string }) => w.id) }).then(() => 'replaced', (e) => e.code);
    }
    outcomes.salvage = await s.recovery.salvage({ confirmed: true }).then(() => 'replaced', (e) => e.code);
    outcomes.startNew = await s.recovery.startNew({ acceptLossOfUnresolvedRecords: true }).then(() => 'replaced', (e) => e.code);
    return outcomes;
  };

  it('6. a live v4 database whose required record is unknown: Restore, Salvage and Start new all refuse; nothing replaced, evidence kept', async () => {
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir);
    s.close();
    unconstrainCompatibility(statePaths(dataDir).db);
    const db = new DatabaseSync(statePaths(dataDir).db);
    db.exec('DELETE FROM compatibility');
    db.close();
    const before = sha(statePaths(dataDir).db);
    s.open();
    expect(s.status()).toMatchObject({ state: 'damaged', cause: 'minimum-build-unknown' });
    const outcomes = await everyRecovery(s, backup.path);
    // The preview reports it; applying refuses before anything is kept or replaced.
    expect((outcomes.restoreBlockers as string[]).join(' ')).toMatch(/minimum build cannot be established/);
    expect(outcomes.restore).toBe('compatibility-unknown');
    expect(outcomes.salvage).toBe('compatibility-unknown');
    expect(outcomes.startNew).toBe('compatibility-unknown');
    expect(sha(statePaths(dataDir).db)).toBe(before);
    const kept = (s.status() as { preservedDir: string }).preservedDir;
    expect(existsSync(join(kept, 'vermilian-state.sqlite'))).toBe(true);
  });

  it('6. a machine-local computer whose recorded minimum is missing or invalid: no recovery replaces its data', async () => {
    for (const minimum of [undefined, 0, 'x']) {
      const dataDir = newDir();
      const { s, backup } = await withBackup(dataDir);
      s.close();
      tamperOperation(statePaths(dataDir).db, 'open-op');
      machineLocal(dataDir, minimum);
      const before = sha(statePaths(dataDir).db);
      s.open();
      const outcomes = await everyRecovery(s, backup.path);
      expect(outcomes, `minimum_build ${String(minimum)}`).toMatchObject({ restore: 'compatibility-unknown', salvage: 'compatibility-unknown', startNew: 'compatibility-unknown' });
      expect(sha(statePaths(dataDir).db)).toBe(before);
    }
  });

  it('6. a computer recorded for a newer build: every recovery refuses as incompatible', async () => {
    const dataDir = newDir();
    const { s, backup } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'open-op');
    machineLocal(dataDir, 5);
    const before = sha(statePaths(dataDir).db);
    s.open();
    expect(await everyRecovery(s, backup.path)).toMatchObject({ restore: 'incompatible', salvage: 'incompatible', startNew: 'incompatible' });
    expect(sha(statePaths(dataDir).db)).toBe(before);
  });

  it('6. a backup whose required record is unknown, or that requires less than this computer, is never restored', async () => {
    const dataDir = newDir();
    const s = store(dataDir, { dataBuild: 3 });
    const low = await s.backupNow('daily'); // baseline minimum 1
    raise(s, 3);
    machineLocal(dataDir, 3);
    const lowered = await previewed(s, low.path);
    expect(lowered.p.blockers.join(' ')).toMatch(/requires minimum build 1, below this computer's 3/);
    await expect(s.recovery.apply(lowered.p.token, lowered.confirm)).rejects.toMatchObject({ code: 'blocked' });
    expect(readMinimumBuild(journal(s))).toBe(3);
  });

  it('7. salvage keeps a valid recorded minimum build above the baseline', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir, { dataBuild: 3 });
    raise(s, 3);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'open-op');
    s.open();
    await s.recovery.salvage({ confirmed: true });
    expect(readMinimumBuild(journal(s))).toBe(3);
  });

  it('Start new keeps the computer\'s recorded minimum build; it never falls back to the baseline', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir, { dataBuild: 3 });
    s.close();
    damageHeader(statePaths(dataDir).db); // not even the schema version is readable
    machineLocal(dataDir, 3);
    s.open();
    await s.recovery.startNew({ acceptLossOfUnresolvedRecords: true });
    expect(readMinimumBuild(journal(s))).toBe(3);
  });

  for (const which of ['restore', 'salvage'] as const) {
    it(`9. compatibility is established again at replacement, under the write gate: a raise after the ${which} began stops it`, async () => {
      const dataDir = newDir();
      let ref: StateStore | null = null;
      const gate = new ApplicationWriteGate(() => ref as StateStore);
      const { s, backup } = await withBackup(dataDir, { dataBuild: 3, writeGate: gate });
      ref = s;
      s.close();
      tamperOperation(statePaths(dataDir).db, 'open-op');
      s.open();
      const live = sha(statePaths(dataDir).db);
      const { p, confirm } = await previewed(s, backup.path);
      expect(p.blockers).toEqual([]);
      let underGate: boolean | null = null;
      preserve.before = () => {
        if (underGate !== null) return;
        underGate = gate.inside();
        machineLocal(dataDir, 3); // this computer now requires build 3; the replacement records 1
      };
      const run = which === 'restore' ? s.recovery.apply(p.token, confirm) : s.recovery.salvage({ confirmed: true });
      await expect(run).rejects.toMatchObject({ code: 'would-lower-minimum' });
      expect(underGate).toBe(true);
      expect(sha(statePaths(dataDir).db)).toBe(live);
      expect(readdirSync(dataDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });
  }
});
