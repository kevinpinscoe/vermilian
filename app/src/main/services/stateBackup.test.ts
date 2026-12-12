// State database backups (VERM-175, ADR-0014 §5–§7): durable publication and
// fault injection at every step, retention and its boundaries, protection of
// the newest recoverable copy of an unfinished operation, inventory, and the
// compaction of completed operations.

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_RETENTION_DAYS,
  PUBLICATION_STEPS,
  StateBackupError,
  applyBackupRetention,
  backupFileName,
  backupInventory,
  compactCompletedOperations,
  dailyBackupDue,
  listPublishedBackups,
  parseBackupName,
  backupProtection,
  expiredBackups,
  liveOperationStatuses,
  publishStateBackup,
  publishStateCopySync,
  removeAbandonedTemps,
  type BackupKind,
} from './stateBackup';
import { openStateDb, readOperation, statePaths, verifyJournalChecksums } from './stateDb';
import { inImmediateTransaction } from './sqliteStore';
import { damagePage, seedOperation, tempDataDir } from './stateTestFixtures';

let dir: string;
let paths: ReturnType<typeof statePaths>;
let db: DatabaseSync;
let installationId: string;

beforeEach(() => {
  dir = tempDataDir();
  paths = statePaths(dir);
  const r = openStateDb(dir);
  if (r.kind !== 'ready') throw new Error('not ready');
  db = r.db;
  installationId = r.installationId;
});
afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed */
  }
  rmSync(dir, { recursive: true, force: true });
});

const at = (iso: string) => () => new Date(iso);
const publish = (kind: BackupKind, now = '2026-12-12T10:00:00Z', extra: Partial<Parameters<typeof publishStateBackup>[1]> = {}) =>
  publishStateBackup(db, { dir: paths.backups, kind, installationId, now: at(now), ...extra });

describe('durable publication', () => {
  it('publishes a verified, self-contained backup that records what it is inside', async () => {
    seedOperation(db, { id: 'op-1', installationId, workspaceId: 'ws', lock: true });
    const b = await publish('daily');
    expect(b.name).toBe('vermilian-state-daily-20261212T100000Z.sqlite');
    expect(b.directorySynced).toBe(true);
    expect(readdirSync(paths.backups)).toEqual([b.name]); // no temporary file, no -wal
    const copy = new DatabaseSync(b.path, { readOnly: true });
    try {
      expect(copy.prepare('SELECT kind, taken_at, installation_id FROM backup_meta').get()).toEqual({
        kind: 'daily',
        taken_at: '2026-12-12T10:00:00.000Z',
        installation_id: installationId,
      });
      expect(copy.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(verifyJournalChecksums(copy)).toEqual([]);
      expect(readOperation(copy, 'op-1')?.checksums).toEqual(readOperation(db, 'op-1')?.checksums);
    } finally {
      copy.close();
    }
  });

  it('reads back a named operation for a boundary backup, and fails when it is absent', async () => {
    seedOperation(db, { id: 'op-1', installationId });
    await expect(publish('boundary', undefined, { operationId: 'op-1' })).resolves.toMatchObject({ kind: 'boundary' });
    await expect(publish('boundary', undefined, { operationId: 'op-missing' })).rejects.toMatchObject({ step: 'read-back' });
  });

  it('refuses to count a backup of a journal whose rows fail their checksum', async () => {
    seedOperation(db, { id: 'op-1', installationId });
    db.prepare(`UPDATE operation SET kind = 'changed'`).run();
    await expect(publish('daily')).rejects.toMatchObject({ step: 'read-back' });
    expect(listPublishedBackups(paths.backups)).toEqual([]);
  });

  it('on Windows the directory cannot be flushed, and the backup says so', async () => {
    const b = await publish('daily', undefined, { platform: 'win32' });
    expect(b.directorySynced).toBe(false);
  });

  it('never replaces a backup: the same second gets the next sequence', async () => {
    const a = await publish('daily');
    const b = await publish('daily');
    expect(b.name).toBe('vermilian-state-daily-20261212T100000Z-2.sqlite');
    expect(existsSync(a.path)).toBe(true);
  });

  it('publishes a VACUUM INTO copy synchronously (the pre-migration path)', () => {
    seedOperation(db, { id: 'op-1', installationId });
    const b = publishStateCopySync(db, { dir: paths.backups, kind: 'pre-migration', installationId, now: at('2026-12-12T10:00:00Z') });
    expect(b.kind).toBe('pre-migration');
    expect(listPublishedBackups(paths.backups).map((e) => e.name)).toEqual([b.name]);
  });

  describe.each(PUBLICATION_STEPS)('a failure at %s', (step) => {
    it('counts no partial backup and leaves nothing behind', async () => {
      seedOperation(db, { id: 'op-1', installationId });
      const faults = {
        [step]: () => {
          throw new Error(`injected ${step} failure`);
        },
      };
      const error = await publish('boundary', undefined, { operationId: 'op-1', faults }).catch((e) => e);
      expect(error).toBeInstanceOf(StateBackupError);
      expect(error.step).toBe(step);
      expect(readdirSync(paths.backups)).toEqual([]);
      expect(() => publishStateCopySync(db, { dir: paths.backups, kind: 'pre-migration', installationId, faults })).toThrow(StateBackupError);
      expect(readdirSync(paths.backups)).toEqual([]);
    });
  });

  it('removes temporary files a crashed publication left, never a published backup', async () => {
    const b = await publish('daily');
    const stray = join(paths.backups, '.tmp-999-abc.sqlite');
    new DatabaseSync(stray).close();
    expect(removeAbandonedTemps(paths.backups)).toEqual(['.tmp-999-abc.sqlite']);
    expect(readdirSync(paths.backups)).toEqual([b.name]);
  });
});

describe('names', () => {
  it('round-trip, and nothing else counts as a backup', () => {
    const now = new Date('2026-12-12T10:11:12Z');
    expect(parseBackupName(backupFileName('pre-recovery', now, 3))).toEqual({ kind: 'pre-recovery', takenAt: now });
    expect(parseBackupName('.tmp-1-a.sqlite')).toBeNull();
    expect(parseBackupName('runway-backup.sqlite')).toBeNull();
  });
});

describe('retention (approved 2026-12-04)', () => {
  const now = new Date('2026-12-31T12:00:00Z');
  const ago = (days: number, minutes = 0) => new Date(now.getTime() - days * 86_400_000 - minutes * 60_000).toISOString();

  it('applies each kind\'s window exactly at its boundary', async () => {
    const made: Record<string, string> = {};
    for (const kind of ['daily', 'boundary', 'pre-migration', 'pre-recovery'] as BackupKind[]) {
      const days = BACKUP_RETENTION_DAYS[kind];
      made[`${kind}-inside`] = (await publish(kind, ago(days, -1))).name;
      made[`${kind}-outside`] = (await publish(kind, ago(days, 1))).name;
    }
    const removed = applyBackupRetention(listPublishedBackups(paths.backups), [], now).removed.sort();
    expect(removed).toEqual(
      ['daily-outside', 'boundary-outside', 'pre-migration-outside', 'pre-recovery-outside'].map((k) => made[k]).sort(),
    );
    const left = listPublishedBackups(paths.backups).map((e) => e.name).sort();
    expect(left).toEqual(['daily-inside', 'boundary-inside', 'pre-migration-inside', 'pre-recovery-inside'].map((k) => made[k]).sort());
  });

  it('never removes the oldest or newest recovery point of an unfinished operation, whatever its age', async () => {
    seedOperation(db, { id: 'op-open', installationId, status: 'applying' });
    const oldest = await publish('daily', ago(62));
    const middle = await publish('daily', ago(61));
    const newest = await publish('daily', ago(60));
    const entries = listPublishedBackups(paths.backups);
    const protection = backupProtection(entries, liveOperationStatuses(db), expiredBackups(entries, now));
    expect(protection).toEqual({ protected: [newest.name, oldest.name], unverifiable: [] });
    expect(applyBackupRetention(entries, protection.protected, now).removed).toEqual([middle.name]);
    expect(existsSync(oldest.path) && existsSync(newest.path)).toBe(true);
  });

  it('protects an older copy when the newest one is not recoverable', async () => {
    for (let i = 0; i < 120; i++) seedOperation(db, { id: `op-${i}`, installationId, status: 'pending', padding: 400 });
    const older = await publish('daily', ago(30));
    const newer = await publish('daily', ago(20));
    damagePage(newer.path, 10);
    damagePage(newer.path, 11);
    const protection = backupProtection(listPublishedBackups(paths.backups), liveOperationStatuses(db));
    expect(protection).toEqual({ protected: [older.name], unverifiable: [newer.name] });
  });

  it('is due once per local day, for daily backups only', async () => {
    const day = new Date(2026, 11, 12, 9, 0, 0);
    expect(dailyBackupDue([], day)).toBe(true);
    await publish('boundary', day.toISOString());
    expect(dailyBackupDue(listPublishedBackups(paths.backups), day)).toBe(true);
    await publish('daily', day.toISOString());
    expect(dailyBackupDue(listPublishedBackups(paths.backups), new Date(2026, 11, 12, 23, 0, 0))).toBe(false);
    expect(dailyBackupDue(listPublishedBackups(paths.backups), new Date(2026, 11, 13, 0, 1, 0))).toBe(true);
  });

  it('reports the inventory, including which backups are protected', async () => {
    const a = await publish('daily', ago(1));
    await publish('pre-recovery', ago(2));
    const inv = backupInventory(listPublishedBackups(paths.backups), { protected: [a.name], unverifiable: [] });
    expect(inv).toMatchObject({ count: 2, protected: [a.name], unverifiable: [], protectionKnown: true, byKind: { daily: 1, 'pre-recovery': 1 } });
    expect(inv.totalBytes).toBeGreaterThan(0);
    expect(backupInventory([], null).protectionKnown).toBe(false);
  });
});

describe('journal retention: completed operations compacted after 90 days', () => {
  it('compacts only old completed operations, keeping a verified summary row', () => {
    const now = new Date('2026-12-31T00:00:00Z');
    const old = new Date(now.getTime() - 91 * 86_400_000).toISOString();
    const recent = new Date(now.getTime() - 89 * 86_400_000).toISOString();
    seedOperation(db, { id: 'old-completed', installationId, status: 'completed', updatedAt: old });
    seedOperation(db, { id: 'recent-completed', installationId, status: 'completed', updatedAt: recent });
    for (const status of ['failed', 'unresolved', 'quarantined'] as const) {
      seedOperation(db, { id: `old-${status}`, installationId, status, updatedAt: old });
    }
    const compacted = inImmediateTransaction(db, () => compactCompletedOperations(db, now));
    expect(compacted).toEqual(['old-completed']);
    const read = readOperation(db, 'old-completed');
    expect(read?.operation).toMatchObject({ status: 'completed', intent: null, base_state: null, compacted_at: now.toISOString() });
    expect(read?.steps).toEqual([]);
    expect(read?.events).toEqual([]);
    expect(readOperation(db, 'recent-completed')?.steps).toHaveLength(2);
    for (const status of ['failed', 'unresolved', 'quarantined']) expect(readOperation(db, `old-${status}`)?.steps).toHaveLength(2);
    expect(verifyJournalChecksums(db)).toEqual([]);
  });
});
