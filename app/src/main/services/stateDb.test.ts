// The state database (VERM-175, ADR-0014 §4–§5): creation, installation ID,
// row checksums, damage detection and preservation, refusals, migration,
// another installation's database, and the fail-closed Runway edit rule.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  INSTALLATION_FILENAME,
  STATE_APPLICATION_ID,
  STATE_DB_FILENAME,
  STATE_SCHEMA_VERSION,
  STATE_V1_TABLES,
  STATE_V3_TABLES,
  STATE_V4_TABLES,
  openStateDb,
  readMinimumBuild,
  recordMinimumBuildIn,
  readOperation,
  rowChecksum,
  runwayEditDecision,
  statePaths,
  verifyJournalChecksums,
  type StateOpenResult,
} from './stateDb';
import { missingTables, pragmaInt } from './sqliteStore';
import { DATA_BUILD } from '../../shared/storageActivation';
import {
  damageHeader,
  damagePage,
  seedOperation,
  tamperLock,
  tamperOperation,
  tempDataDir,
  truncateHalf,
} from './stateTestFixtures';

let dir: string;
let paths: ReturnType<typeof statePaths>;
const opened: DatabaseSync[] = [];

beforeEach(() => {
  dir = tempDataDir();
  paths = statePaths(dir);
});
afterEach(() => {
  for (const db of opened.splice(0)) {
    try {
      db.close();
    } catch {
      /* closed */
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function open(options: Parameters<typeof openStateDb>[1] = {}): StateOpenResult {
  const r = openStateDb(dir, options);
  if (r.kind === 'ready') opened.push(r.db);
  return r;
}

function ready(options: Parameters<typeof openStateDb>[1] = {}) {
  const r = open(options);
  if (r.kind !== 'ready') throw new Error(`expected ready, got ${r.kind}: ${'detail' in r ? r.detail : ''}`);
  return r;
}

function closeAll() {
  for (const db of opened.splice(0)) db.close();
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** A ready database with enough operations to span many pages, closed. */
function populated(count = 200, currentVersion = STATE_SCHEMA_VERSION): string {
  const r = ready({ currentVersion });
  for (let i = 0; i < count; i++) {
    seedOperation(r.db, { id: `op-${String(i).padStart(4, '0')}`, installationId: r.installationId, status: 'completed', padding: 400 });
  }
  closeAll();
  return r.installationId;
}

describe('creation', () => {
  it('creates schema v1 with its application ID, WAL, synchronous=FULL and this installation', () => {
    const r = ready();
    expect(r.created).toBe(true);
    expect(pragmaInt(r.db, 'application_id')).toBe(STATE_APPLICATION_ID);
    expect(pragmaInt(r.db, 'user_version')).toBe(STATE_SCHEMA_VERSION);
    expect(r.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(pragmaInt(r.db, 'synchronous')).toBe(2); // FULL
    expect(missingTables(r.db, STATE_V1_TABLES)).toEqual([]);
    const file = JSON.parse(readFileSync(join(dir, INSTALLATION_FILENAME), 'utf8'));
    expect(file.installationId).toBe(r.installationId);
    expect(r.db.prepare('SELECT installation_id FROM installation').get()).toEqual({ installation_id: r.installationId });
  });

  it('keeps the same installation ID across opens', () => {
    const first = ready().installationId;
    closeAll();
    const second = ready();
    expect(second.installationId).toBe(first);
    expect(second.created).toBe(false);
    expect(second.foreignInstallation).toBeUndefined();
  });

  it('refuses, creating nothing, when the installation file cannot be read', () => {
    writeFileSync(join(dir, INSTALLATION_FILENAME), '{ not json');
    const r = open();
    expect(r).toMatchObject({ kind: 'unavailable', cause: 'installation-id' });
    expect(existsSync(paths.db)).toBe(false);
    expect(readFileSync(join(dir, INSTALLATION_FILENAME), 'utf8')).toBe('{ not json');
  });

  it('refuses a missing database while backups of it exist: starting a new one is Kevin\'s decision', () => {
    mkdirSync(paths.backups);
    writeFileSync(join(paths.backups, 'vermilian-state-daily-20261211T100000Z.sqlite'), 'x');
    const r = open();
    expect(r).toMatchObject({ kind: 'unavailable', cause: 'missing-with-backups' });
    expect(existsSync(paths.db)).toBe(false);
  });
});

describe('row checksums', () => {
  it('cover every canonical field and tell NULL from the string "null"', () => {
    const row = { workspace_id: 'w', operation_id: 'o', acquired_at: 't' };
    expect(rowChecksum('workspace_lock', row)).toMatch(/^[0-9a-f]{64}$/);
    expect(rowChecksum('workspace_lock', { ...row, acquired_at: 'u' })).not.toBe(rowChecksum('workspace_lock', row));
    const step = { operation_id: 'o', step_no: 1, description: 'd', status: 'planned', outcome: null, updated_at: 't' };
    expect(rowChecksum('operation_step', step)).not.toBe(rowChecksum('operation_step', { ...step, outcome: 'null' }));
    expect(rowChecksum('operation_step', step)).toBe(rowChecksum('operation_step', { ...step, checksum: 'ignored', extra: 1 }));
  });

  it('are written with every journal row and verified on read', () => {
    const r = ready();
    seedOperation(r.db, { id: 'op-1', installationId: r.installationId, workspaceId: 'ws', lock: true, steps: 3 });
    expect(verifyJournalChecksums(r.db)).toEqual([]);
    const read = readOperation(r.db, 'op-1');
    expect(read?.steps).toHaveLength(3);
    expect(read?.checksums).toHaveLength(5); // operation, 3 steps, 1 event
    r.db.prepare(`UPDATE operation_step SET description = 'changed' WHERE step_no = 2`).run();
    expect(verifyJournalChecksums(r.db)).toEqual([{ table: 'operation_step', key: 'op-1#2' }]);
    expect(() => readOperation(r.db, 'op-1')).toThrow(/fails its checksum/);
  });
});

describe('damage on open: preserved, left in place, fail closed', () => {
  function expectPreserved(r: StateOpenResult, cause: string, before: string) {
    expect(r).toMatchObject({ kind: 'damaged', cause });
    if (r.kind !== 'damaged') return;
    expect(sha(paths.db)).toBe(before); // the original is untouched
    const copy = join(r.preservedDir, STATE_DB_FILENAME);
    expect(sha(copy)).toBe(before);
    expect(r.preservedDir.startsWith(paths.damaged)).toBe(true);
  }

  it('a damaged header', () => {
    populated(5);
    damageHeader(paths.db);
    const before = sha(paths.db);
    expectPreserved(open(), 'not-a-database', before);
  });

  it('a failed quick_check (overwritten pages)', () => {
    populated();
    damagePage(paths.db, 20);
    damagePage(paths.db, 21);
    const before = sha(paths.db);
    expectPreserved(open(), 'integrity', before);
  });

  it('a truncated file', () => {
    populated();
    truncateHalf(paths.db);
    const before = sha(paths.db);
    const r = open();
    expect(r.kind).toBe('damaged');
    expect(sha(paths.db)).toBe(before);
  });

  it('a journal row that fails its checksum', () => {
    populated(3);
    tamperOperation(paths.db, 'op-0001');
    const before = sha(paths.db);
    const r = open();
    expectPreserved(r, 'journal-checksums', before);
    if (r.kind === 'damaged') expect(r.detail).toMatch(/operation op-0001/);
  });

  it('a missing journal table', () => {
    populated(1);
    const db = new DatabaseSync(paths.db);
    db.exec('DROP TABLE operation_event');
    db.close();
    expect(open()).toMatchObject({ kind: 'damaged', cause: 'journal-tables' });
  });

  it('a foreign SQLite file', () => {
    const db = new DatabaseSync(paths.db);
    db.exec('CREATE TABLE other (x)');
    db.close();
    expect(open()).toMatchObject({ kind: 'damaged', cause: 'foreign-database' });
  });

  it('preserves once: a damaged file left in place is not copied again at the next start', () => {
    populated(5);
    damageHeader(paths.db);
    const first = open();
    const second = open();
    expect(first.kind === 'damaged' && second.kind === 'damaged' && first.preservedDir === second.preservedDir).toBe(true);
    expect(readdirSync(paths.damaged)).toHaveLength(1);
  });
});

describe('refused untouched', () => {
  it('a newer schema: nothing preserved, nothing changed', () => {
    populated(1);
    const db = new DatabaseSync(paths.db);
    db.exec(`PRAGMA user_version = ${STATE_SCHEMA_VERSION + 1}`);
    db.close();
    const before = sha(paths.db);
    expect(open()).toMatchObject({ kind: 'unavailable', cause: 'newer-schema' });
    expect(sha(paths.db)).toBe(before);
    expect(existsSync(paths.damaged)).toBe(false);
  });
});

describe('migration (v1 to v2, VERM-244; v2 to v3, VERM-245)', () => {
  it('takes the pre-migration backup first, then migrates under BEGIN IMMEDIATE', () => {
    populated(3, 1);
    const calls: number[] = [];
    const r = ready({
      preMigrationBackup: (db, from) => {
        calls.push(from);
        expect(pragmaInt(db, 'user_version')).toBe(1); // before the migration
        return '/backups/pre';
      },
    });
    expect(calls).toEqual([1]);
    expect(r.migratedFrom).toEqual({ version: 1, backupPath: '/backups/pre' });
    expect(pragmaInt(r.db, 'user_version')).toBe(STATE_SCHEMA_VERSION);
    expect(missingTables(r.db, STATE_V3_TABLES)).toEqual([]);
    expect(r.db.prepare('SELECT count(*) AS n FROM operation').get()).toEqual({ n: 3 });
    expect(verifyJournalChecksums(r.db)).toEqual([]);
  });

  it('a v2 database migrates to the current schema after its pre-migration backup, keeping its journal', () => {
    populated(3, 2);
    const calls: number[] = [];
    const r = ready({
      preMigrationBackup: (db, from) => {
        calls.push(from);
        expect(missingTables(db, ['workspace'])).toEqual(['workspace']); // before the migration
        return '/backups/pre-v3';
      },
    });
    expect(calls).toEqual([2]);
    expect(r.migratedFrom).toEqual({ version: 2, backupPath: '/backups/pre-v3' });
    expect(pragmaInt(r.db, 'user_version')).toBe(STATE_SCHEMA_VERSION);
    expect(missingTables(r.db, STATE_V3_TABLES)).toEqual([]);
    expect(r.db.prepare('SELECT count(*) AS n FROM operation').get()).toEqual({ n: 3 });
    expect(verifyJournalChecksums(r.db)).toEqual([]);
  });

  it('a new database is created at the current version with every table', () => {
    const r = ready();
    expect(pragmaInt(r.db, 'user_version')).toBe(STATE_SCHEMA_VERSION);
    expect(missingTables(r.db, STATE_V3_TABLES)).toEqual([]);
  });

  it('a v2 database missing a coordination table is damaged, not migrated', () => {
    populated(1);
    const raw = new DatabaseSync(paths.db);
    raw.exec('DROP TABLE recovery_step');
    raw.close();
    expect(open()).toMatchObject({ kind: 'damaged', cause: 'journal-tables' });
  });

  it('leaves the file at v1, unchanged, when the pre-migration backup fails', () => {
    populated(3, 1);
    const before = sha(paths.db);
    const r = open({
      preMigrationBackup: () => {
        throw new Error('disk full');
      },
    });
    expect(r).toMatchObject({ kind: 'unavailable', cause: 'migration-backup-failed' });
    expect(sha(paths.db)).toBe(before);
  });
});

describe('minimum build (VERM-249, ADR-0015 D10, R1)', () => {
  it('a v3 database migrates to v4 after its pre-migration backup; no minimum is recorded until a migration records one', () => {
    populated(3, 3);
    const calls: number[] = [];
    const r = ready({ preMigrationBackup: (_db, from) => (calls.push(from), '/backups/pre-v4') });
    expect(calls).toEqual([3]);
    expect(pragmaInt(r.db, 'user_version')).toBe(4);
    expect(missingTables(r.db, STATE_V4_TABLES)).toEqual([]);
    expect(readMinimumBuild(r.db)).toBeNull();
    expect(r.db.prepare('SELECT count(*) AS n FROM operation').get()).toEqual({ n: 3 });
  });

  it('records a minimum build and only ever raises it', () => {
    const r = ready();
    expect(recordMinimumBuildIn(r.db, 1, new Date('2026-12-15T10:00:00Z'))).toBe(1);
    expect(recordMinimumBuildIn(r.db, 3, new Date('2026-12-15T11:00:00Z'))).toBe(3);
    expect(recordMinimumBuildIn(r.db, 2, new Date('2026-12-15T12:00:00Z'))).toBe(3);
    expect(readMinimumBuild(r.db)).toBe(3);
    expect(() => recordMinimumBuildIn(r.db, 0, new Date())).toThrow(/Not a valid minimum build/);
  });

  it('a database recorded for a newer build is refused untouched, like a newer schema', () => {
    const r = ready();
    recordMinimumBuildIn(r.db, DATA_BUILD + 1, new Date('2026-12-15T10:00:00Z'));
    closeAll();
    const before = sha(paths.db);
    const refused = open();
    expect(refused).toMatchObject({ kind: 'unavailable', cause: 'newer-build' });
    expect((refused as { detail: string }).detail).toMatch(new RegExp(`minimum build ${DATA_BUILD + 1}; this version is build ${DATA_BUILD}`));
    expect(sha(paths.db)).toBe(before);
    expect(existsSync(paths.damaged)).toBe(false); // not damaged, so nothing preserved
  });

  it('a database recorded for this build opens', () => {
    const r = ready();
    recordMinimumBuildIn(r.db, DATA_BUILD, new Date('2026-12-15T10:00:00Z'));
    closeAll();
    expect(ready().kind).toBe('ready');
  });
});

describe('a database from another installation', () => {
  it('quarantines that installation\'s unfinished operations, never this one\'s, and adopts the database', () => {
    const own = populated(0);
    const db = new DatabaseSync(paths.db);
    const other = '11111111-2222-4333-8444-555555555555';
    db.prepare('UPDATE installation SET installation_id = ?').run(other);
    seedOperation(db, { id: 'theirs-pending', installationId: other, status: 'pending' });
    seedOperation(db, { id: 'theirs-unresolved', installationId: other, status: 'unresolved' });
    seedOperation(db, { id: 'theirs-done', installationId: other, status: 'completed' });
    seedOperation(db, { id: 'mine', installationId: own, status: 'pending' });
    db.close();

    const r = ready();
    expect(r.foreignInstallation).toEqual({ source: other, quarantined: ['theirs-pending', 'theirs-unresolved'] });
    const status = (id: string) => (r.db.prepare('SELECT status FROM operation WHERE operation_id = ?').get(id) as { status: string }).status;
    expect(status('theirs-pending')).toBe('quarantined');
    expect(status('theirs-unresolved')).toBe('quarantined');
    expect(status('theirs-done')).toBe('completed');
    expect(status('mine')).toBe('pending');
    expect(readOperation(r.db, 'theirs-pending')?.events.at(-1)).toMatchObject({ from_status: 'pending', to_status: 'quarantined' });
    expect(verifyJournalChecksums(r.db)).toEqual([]);
    closeAll();
    expect(ready().foreignInstallation).toBeUndefined();
  });
});

describe('fail closed: may a local Runway edit go ahead?', () => {
  it('yes when the workspace holds no lock; no when it does', () => {
    const r = ready();
    seedOperation(r.db, { id: 'op-a', installationId: r.installationId, workspaceId: 'ws-a', lock: true });
    expect(runwayEditDecision(r.db, 'ws-b')).toEqual({ ok: true });
    expect(runwayEditDecision(r.db, 'ws-a')).toMatchObject({ ok: false, reason: expect.stringMatching(/op-a/) });
    expect(runwayEditDecision(r.db, undefined)).toMatchObject({ ok: false });
  });

  it('a damaged lock record counts as held, for every workspace', () => {
    const r = ready();
    seedOperation(r.db, { id: 'op-a', installationId: r.installationId, workspaceId: 'ws-a', lock: true });
    closeAll();
    tamperLock(paths.db, 'ws-a');
    const db = new DatabaseSync(paths.db, { readOnly: true });
    try {
      expect(runwayEditDecision(db, 'ws-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/damaged/) });
    } finally {
      db.close();
    }
  });

  it('an unreadable lock table counts as held', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(runwayEditDecision(db, 'ws')).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot be read/) });
    } finally {
      db.close();
    }
  });
});
