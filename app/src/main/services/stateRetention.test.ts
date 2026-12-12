// Regression tests for the VERM-175 retention-safety corrections (Kevin,
// 2026-12-12), on synthetic data in isolated temporary profiles:
//   1. failed and quarantined operations keep protected recovery points, and
//      that survives the restore of an older database and a restart;
//   2. retention is decided against the complete inventory: several expired
//      backups cannot all go when one holds the last recoverable copy, a newer
//      copy never displaces an older one, and a damaged or incompatible backup
//      never displaces a valid recovery point;
//   3. a backup directory that cannot be inspected never authorizes a first
//      initialization;
//   4. journal damage found after start-up suspends destructive retention.

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyBackupRetention,
  backupProtection,
  expiredBackups,
  listPublishedBackups,
  summarizeBackup,
} from './stateBackup';
import { PRESERVED_STATUSES, UNFINISHED_STATUSES, openStateDb, statePaths } from './stateDb';
import { StateStore } from './stateStore';
import { damageHeader, seedOperation, tamperOperation, tempDataDir } from './stateTestFixtures';

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newDir(): string {
  const d = tempDataDir();
  dirs.push(d);
  return d;
}

function store(dataDir: string, now: () => Date): StateStore {
  const s = new StateStore({ dataDir, now });
  stores.push(s);
  s.open();
  return s;
}

const journal = (s: StateStore) => s.requireJournal('test');
const idOf = (s: StateStore) => (s.status() as { installationId: string }).installationId;
const removeOperation = (db: DatabaseSync, id: string) => {
  for (const t of ['operation_event', 'operation_step', 'operation']) db.prepare(`DELETE FROM ${t} WHERE operation_id = ?`).run(id);
};

describe('1. failed and quarantined operations are preserved', () => {
  it('is a separate predicate: execution and recovery still see only the unfinished statuses', () => {
    expect(UNFINISHED_STATUSES).not.toContain('failed');
    expect(UNFINISHED_STATUSES).not.toContain('quarantined');
    expect([...PRESERVED_STATUSES].sort()).toEqual([...UNFINISHED_STATUSES, 'failed', 'quarantined'].sort());
  });

  it('keeps the recovery points of failed and quarantined operations, across a restart', async () => {
    const dataDir = newDir();
    let now = new Date('2026-09-01T10:00:00Z');
    const s = store(dataDir, () => now);
    seedOperation(journal(s), { id: 'f', installationId: idOf(s), status: 'failed' });
    seedOperation(journal(s), { id: 'q', installationId: idOf(s), status: 'quarantined' });
    const b0 = await s.backupNow('daily');
    now = new Date('2026-09-02T10:00:00Z');
    const b1 = await s.backupNow('daily');
    now = new Date('2026-09-03T10:00:00Z');
    const b2 = await s.backupNow('daily');

    now = new Date('2026-12-15T10:00:00Z'); // all three are past retention
    const r = await s.maintenance();
    expect(r.retentionSuspended).toBeNull();
    // Today's daily backup is now the newest recovery point; the oldest stays too.
    const today = r.daily!;
    const held = summarizeBackup(today.path);
    expect(held.ok && [held.operations.get('f'), held.operations.get('q')]).toEqual(['failed', 'quarantined']);
    expect(r.protectedBackups).toEqual([b0.name]);
    expect(r.removedBackups).toEqual([b2.name, b1.name]);

    s.close();
    const again = store(dataDir, () => now);
    const r2 = await again.maintenance();
    expect(r2.removedBackups).toEqual([]);
    expect(existsSync(b0.path) && existsSync(today.path)).toBe(true);
  });

  it('restoring an older database that predates a failed operation does not remove its protection', async () => {
    const dataDir = newDir();
    let now = new Date('2026-09-01T10:00:00Z');
    const s = store(dataDir, () => now);
    const b0 = await s.backupNow('daily');
    now = new Date('2026-09-02T10:00:00Z');
    seedOperation(journal(s), { id: 'f', installationId: idOf(s), status: 'failed' });
    const b1 = await s.backupNow('daily');
    now = new Date('2026-09-03T10:00:00Z');
    const p = await s.recovery.preview(b0.path);
    const restored = await s.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w) => w.id) });
    const preRecovery = (restored.destinationKept.path as string).split('/').pop();

    now = new Date('2026-12-15T10:00:00Z');
    const r = await s.maintenance();
    expect(r.protectedBackups).toEqual([preRecovery, b1.name]);
    expect(r.removedBackups).toEqual([b0.name]);

    s.close();
    const again = store(dataDir, () => now);
    expect((await again.maintenance()).removedBackups).toEqual([]);
    expect(existsSync(b1.path)).toBe(true);
  });
});

describe('2. retention selection over the complete inventory', () => {
  const now = new Date('2026-12-31T12:00:00Z');
  const ago = (days: number) => () => new Date(now.getTime() - days * 86_400_000);

  it('several expired backups cannot all go when one holds the last recoverable copy', async () => {
    const dataDir = newDir();
    let clock = ago(70);
    const s = store(dataDir, () => clock());
    const id = idOf(s);
    seedOperation(journal(s), { id: 'x', installationId: id, status: 'pending' });
    const only = await s.backupNow('daily');
    removeOperation(journal(s), 'x'); // as after a restore of a database that predates x
    clock = ago(69);
    const a = await s.backupNow('daily');
    clock = ago(68);
    const b = await s.backupNow('daily');

    const entries = listPublishedBackups(statePaths(dataDir).backups);
    const expired = expiredBackups(entries, now);
    expect(expired.map((e) => e.name).sort()).toEqual([only.name, a.name, b.name].sort());
    const protection = backupProtection(entries, new Map(), expired, (e) => summarizeBackup(e.path));
    expect(protection).toEqual({ protected: [only.name], unverifiable: [] });
    const removed = applyBackupRetention(entries, protection.protected, now).removed;
    expect(removed.sort()).toEqual([a.name, b.name].sort());
    const left = listPublishedBackups(statePaths(dataDir).backups);
    expect(left.map((e) => e.name)).toEqual([only.name]);
    const summary = summarizeBackup(only.path);
    expect(summary.ok && summary.operations.get('x')).toBe('pending');
  });

  it('a damaged or incompatible newer backup never displaces a valid recovery point, and is kept', async () => {
    const dataDir = newDir();
    let clock = ago(70);
    const s = store(dataDir, () => clock());
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'quarantined' });
    const valid = await s.backupNow('daily');
    clock = ago(69);
    const damaged = await s.backupNow('daily');
    clock = ago(68);
    const incompatible = await s.backupNow('daily');
    damageHeader(damaged.path);
    const bump = new DatabaseSync(incompatible.path);
    bump.exec('PRAGMA user_version = 7');
    bump.close();
    removeOperation(journal(s), 'x');

    const entries = listPublishedBackups(statePaths(dataDir).backups);
    const protection = backupProtection(entries, new Map(), expiredBackups(entries, now), (e) => summarizeBackup(e.path));
    expect(protection.protected).toEqual([valid.name]);
    expect(protection.unverifiable.sort()).toEqual([damaged.name, incompatible.name].sort());
    const removed = applyBackupRetention(entries, [...protection.protected, ...protection.unverifiable], now).removed;
    expect(removed).toEqual([]);
    expect(existsSync(valid.path)).toBe(true);
  });

  it('a newer copy that is itself eligible for deletion never displaces the protected one: both are kept', async () => {
    const dataDir = newDir();
    let clock = ago(70);
    const s = store(dataDir, () => clock());
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'failed' });
    const older = await s.backupNow('daily');
    clock = ago(60);
    const newer = await s.backupNow('daily');
    const entries = listPublishedBackups(statePaths(dataDir).backups);
    const protection = backupProtection(entries, new Map([['x', 'failed']]), expiredBackups(entries, now), (e) => summarizeBackup(e.path));
    expect(protection.protected).toEqual([newer.name, older.name]);
    expect(applyBackupRetention(entries, protection.protected, now).removed).toEqual([]);
  });

  it('a resolved operation no longer holds its recovery points', async () => {
    const dataDir = newDir();
    const s = store(dataDir, ago(70));
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'failed' });
    const old = await s.backupNow('daily');
    const entries = listPublishedBackups(statePaths(dataDir).backups);
    const protection = backupProtection(entries, new Map([['x', 'completed']]), expiredBackups(entries, now), (e) => summarizeBackup(e.path));
    expect(protection).toEqual({ protected: [], unverifiable: [] });
    expect(applyBackupRetention(entries, protection.protected, now).removed).toEqual([old.name]);
  });

  it('a summary that throws is treated as unverifiable, so the backup is kept', async () => {
    const dataDir = newDir();
    const s = store(dataDir, ago(70));
    const b = await s.backupNow('daily');
    const entries = listPublishedBackups(statePaths(dataDir).backups);
    const protection = backupProtection(entries, new Map(), entries, () => {
      throw new Error('EIO');
    });
    expect(protection).toEqual({ protected: [], unverifiable: [b.name] });
  });
});

describe('3. a backup directory that cannot be inspected', () => {
  it('never authorizes a first initialization', () => {
    const dataDir = newDir();
    const paths = statePaths(dataDir);
    writeFileSync(paths.backups, 'not a directory'); // readdir fails with ENOTDIR, not ENOENT
    const r = openStateDb(dataDir);
    expect(r).toMatchObject({ kind: 'unavailable', cause: 'initialization-unknown' });
    expect(existsSync(paths.db)).toBe(false);
    expect(existsSync(paths.initialized)).toBe(false);
  });

  it('a directory that does not exist, or was read and holds no backup, still allows a first start', () => {
    const first = openStateDb(newDir());
    expect(first.kind).toBe('ready');
    if (first.kind === 'ready') first.db.close();
  });
});

describe('4. journal damage found after start-up suspends retention', () => {
  it('removes nothing, reports why and fails closed', async () => {
    const dataDir = newDir();
    let now = new Date('2026-09-01T10:00:00Z');
    const s = store(dataDir, () => now);
    const old = await s.backupNow('daily');
    now = new Date('2026-12-15T10:00:00Z');
    await s.backupNow('daily'); // today's daily is taken, so maintenance goes straight to retention
    seedOperation(journal(s), { id: 'x', installationId: idOf(s), status: 'completed' });
    tamperOperation(statePaths(dataDir).db, 'x');

    const r = await s.maintenance();
    expect(r.retentionSuspended).toMatch(/checksum.*no backup was removed/);
    expect(r.removedBackups).toEqual([]);
    expect(r.compactedOperations).toEqual([]);
    expect(existsSync(old.path)).toBe(true);
    expect(s.status()).toMatchObject({ state: 'damaged', cause: 'journal-checksums' });
    expect(() => s.requireJournal('test')).toThrow(/damaged/);
  });
});
