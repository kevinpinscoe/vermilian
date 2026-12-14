// VERM-265: durable commits on macOS (fullfsync, checkpoint_fullfsync,
// synchronous=FULL) for every writable connection to the state database and
// the Runway database, verified by read-back, failing closed otherwise, and
// unchanged on Linux and Windows.
//
// The macOS path is selected by an explicit platform, so these tests run (and
// guard the behaviour) on every CI runner; on a Mac the same settings are also
// what process.platform selects by default.
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationJournal } from './operationJournal';
import { registerOperationKind } from './operationKinds';
import { RUNWAY_APPLICATION_ID, RUNWAY_SCHEMA_V1, RUNWAY_SCHEMA_VERSION, RunwayDbError, openRunwayDb } from './runwayDb';
import {
  DARWIN_DURABILITY_SETTINGS,
  DurabilitySettingsError,
  applyDurabilitySettings,
  readDurabilitySettings,
  verifyDurabilitySettings,
} from './sqliteDurability';
import { STATE_MIGRATIONS, STATE_SCHEMA_VERSION, openStateDb, statePaths, type StateMigration } from './stateDb';
import { pragmaInt } from './sqliteStore';
import { StateStore } from './stateStore';
import { damageHeader, seedOperation, tempDataDir, truncateHalf } from './stateTestFixtures';

const REQUIRED = { synchronous: 2, fullfsync: 1, checkpoint_fullfsync: 1 };
// SQLite's defaults as Node and Electron ship it: FULL, but no F_FULLFSYNC.
const DEFAULTS = { synchronous: 2, fullfsync: 0, checkpoint_fullfsync: 0 };

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const newDir = () => {
  const d = tempDataDir();
  dirs.push(d);
  return d;
};
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

registerOperationKind({ kind: 'durability.test', owner: 'import', idempotent: true, recognition: 'observable', recognizedBy: 'test only' });

describe('applyDurabilitySettings', () => {
  it('requires exactly synchronous=FULL, fullfsync=ON and checkpoint_fullfsync=ON on macOS', () => {
    expect(DARWIN_DURABILITY_SETTINGS).toEqual(REQUIRED);
  });

  it('sets and reads back the settings on macOS', () => {
    const db = new DatabaseSync(join(newDir(), 'x.sqlite'));
    closers.push(() => db.close());
    expect(readDurabilitySettings(db)).toEqual(DEFAULTS);
    applyDurabilitySettings(db, 'darwin');
    expect(readDurabilitySettings(db)).toEqual(REQUIRED);
  });

  it.each(['linux', 'win32'] as const)('changes nothing on %s', (platform) => {
    const db = new DatabaseSync(join(newDir(), 'x.sqlite'));
    closers.push(() => db.close());
    applyDurabilitySettings(db, platform);
    expect(readDurabilitySettings(db)).toEqual(DEFAULTS);
    expect(() => verifyDurabilitySettings(db, platform)).not.toThrow();
  });

  it('fails closed when a setting does not read back as required', () => {
    // A connection that accepts the statements but reports the old values.
    const fake = {
      exec: () => undefined,
      prepare: () => ({ get: () => ({ value: 0 }) }),
    } as unknown as DatabaseSync;
    expect(() => applyDurabilitySettings(fake, 'darwin')).toThrow(DurabilitySettingsError);
    expect(() => applyDurabilitySettings(fake, 'darwin')).toThrow(/fullfsync is 0, required 1/);
  });

  it('fails closed when a setting cannot be set or read', () => {
    const refusing = {
      exec: () => {
        throw new Error('disk I/O error');
      },
      prepare: () => {
        throw new Error('disk I/O error');
      },
    } as unknown as DatabaseSync;
    expect(() => applyDurabilitySettings(refusing, 'darwin')).toThrow(/could not be set: disk I\/O error/);
    expect(() => verifyDurabilitySettings(refusing, 'darwin')).toThrow(/could not be read: disk I\/O error/);
  });

  it('detects a setting turned off after open', () => {
    const db = new DatabaseSync(join(newDir(), 'x.sqlite'));
    closers.push(() => db.close());
    applyDurabilitySettings(db, 'darwin');
    db.exec('PRAGMA checkpoint_fullfsync = OFF');
    expect(() => verifyDurabilitySettings(db, 'darwin')).toThrow(/checkpoint_fullfsync is 0, required 1/);
  });
});

describe('state database (macOS)', () => {
  const open = (dataDir: string, opts: Parameters<typeof openStateDb>[1] = {}) => {
    const r = openStateDb(dataDir, { platform: 'darwin', ...opts });
    if (r.kind === 'ready') closers.push(() => r.db.close());
    return r;
  };

  it('a new database is created with the settings in force, and keeps them, WAL and foreign keys', () => {
    const dir = newDir();
    let atDurability: number | null = null;
    const r = open(dir, {
      durability: (db) => {
        atDurability = pragmaInt(db, 'user_version'); // nothing written yet
        applyDurabilitySettings(db, 'darwin');
      },
    });
    expect(r.kind).toBe('ready');
    if (r.kind !== 'ready') return;
    expect(atDurability).toBe(0);
    expect(r.created).toBe(true);
    expect(readDurabilitySettings(r.db)).toEqual(REQUIRED);
    expect(r.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(pragmaInt(r.db, 'foreign_keys')).toBe(1);
  });

  it('keeps them after reopening', () => {
    const dir = newDir();
    const first = open(dir);
    if (first.kind === 'ready') first.db.close();
    closers.length = 0;
    const second = open(dir);
    expect(second.kind).toBe('ready');
    if (second.kind !== 'ready') return;
    expect(second.created).toBe(false);
    expect(readDurabilitySettings(second.db)).toEqual(REQUIRED);
  });

  it('a migration runs with them already in force', () => {
    const dir = newDir();
    const v1 = openStateDb(dir, { platform: 'darwin', currentVersion: 1 });
    if (v1.kind !== 'ready') throw new Error(v1.kind);
    v1.db.close();
    const during: Record<string, number | null>[] = [];
    const migrations: Record<number, StateMigration> = {
      ...STATE_MIGRATIONS,
      1: (db) => {
        during.push(readDurabilitySettings(db));
        STATE_MIGRATIONS[1](db);
      },
    };
    const r = open(dir, { migrations, preMigrationBackup: () => join(dir, 'copy-not-needed') });
    expect(r.kind).toBe('ready');
    if (r.kind !== 'ready') return;
    expect(r.migratedFrom?.version).toBe(1);
    expect(pragmaInt(r.db, 'user_version')).toBe(STATE_SCHEMA_VERSION);
    expect(during).toEqual([REQUIRED]);
    expect(readDurabilitySettings(r.db)).toEqual(REQUIRED);
  });

  it('fails closed, writing nothing, when the settings cannot be established', () => {
    const dir = newDir();
    const ok = open(dir);
    if (ok.kind === 'ready') ok.db.close();
    closers.length = 0;
    const before = sha(statePaths(dir).db);
    const r = open(dir, {
      durability: () => {
        throw new DurabilitySettingsError('Durable commits could not be established: fullfsync is 0, required 1');
      },
    });
    expect(r).toMatchObject({ kind: 'unavailable', cause: 'durability-settings' });
    expect(sha(statePaths(dir).db)).toBe(before);
  });

  it('a damaged file is still preserved as damage, not reported as a settings failure', () => {
    const dir = newDir();
    const ok = open(dir);
    if (ok.kind === 'ready') ok.db.close();
    closers.length = 0;
    damageHeader(statePaths(dir).db);
    expect(open(dir)).toMatchObject({ kind: 'damaged' });
  });

  it('linux: the settings stay as before', () => {
    const r = openStateDb(newDir(), { platform: 'linux' });
    if (r.kind !== 'ready') throw new Error(r.kind);
    closers.push(() => r.db.close());
    expect(readDurabilitySettings(r.db)).toEqual(DEFAULTS);
  });
});

describe('state store and operation journal (macOS)', () => {
  const store = (dataDir: string) => {
    const s = new StateStore({ dataDir, platform: 'darwin', now: () => new Date('2026-12-14T10:00:00Z') });
    closers.push(() => s.close());
    s.open();
    return s;
  };

  it('the journal connection has them, and an operation commits its intent and locks before it starts', async () => {
    const dir = newDir();
    const s = store(dir);
    const db = s.requireJournal('test');
    expect(readDurabilitySettings(db)).toEqual(REQUIRED);
    const journal = new OperationJournal(s);
    const h = await journal.begin({ kind: 'durability.test', trackerContext: null, workspaceIds: ['ws-a'], baseState: {}, change: {}, steps: ['one'] });
    // Visible to a second connection: committed, not just pending in this one.
    const other = new DatabaseSync(statePaths(dir).db, { readOnly: true });
    closers.push(() => other.close());
    expect(other.prepare('SELECT status FROM operation WHERE operation_id = ?').get(h.operationId)).toBeTruthy();
    expect(other.prepare('SELECT COUNT(*) AS n FROM workspace_lock WHERE operation_id = ?').get(h.operationId)).toEqual({ n: 1 });
    await h.runStep(1, async () => 'ok');
    await h.finish();
  });

  it('after a restore through the recovery path the reopened journal has them again', async () => {
    const dir = newDir();
    const s = store(dir);
    const db = s.requireJournal('test');
    const id = (s.status() as { installationId: string }).installationId;
    for (let i = 0; i < 60; i++) seedOperation(db, { id: `done-${i}`, installationId: id, status: 'completed', padding: 400 });
    await s.backupNow('daily');
    s.close();
    truncateHalf(statePaths(dir).db);
    s.open();
    expect(s.status().state).toBe('damaged');
    const preview = await s.recovery.preview(s.recovery.candidates()[0].path);
    await s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] });
    expect(s.status().state).toBe('ready');
    expect(readDurabilitySettings(s.requireJournal('test'))).toEqual(REQUIRED);
  });
});

describe('Runway database (macOS)', () => {
  const path = () => join(newDir(), 'runway-metadata.sqlite');
  const open = (p: string, opts: Parameters<typeof openRunwayDb>[1] = {}) => {
    const db = openRunwayDb(p, { platform: 'darwin', ...opts });
    closers.push(() => db.close());
    return db;
  };

  it('a new database has them, and keeps them after reopening', () => {
    const p = path();
    const first = open(p);
    expect(readDurabilitySettings(first)).toEqual(REQUIRED);
    first.close();
    closers.length = 0;
    expect(readDurabilitySettings(open(p))).toEqual(REQUIRED);
  });

  it('they are in force before the pre-migration copy and the migration', () => {
    const p = path();
    const raw = new DatabaseSync(p);
    raw.exec(RUNWAY_SCHEMA_V1);
    raw.exec(`PRAGMA application_id = ${RUNWAY_APPLICATION_ID}`);
    raw.exec('PRAGMA user_version = 1');
    raw.close();
    let versionAtDurability: number | null = null;
    const db = open(p, {
      durability: (d) => {
        versionAtDurability = pragmaInt(d, 'user_version');
        applyDurabilitySettings(d, 'darwin');
      },
    });
    expect(versionAtDurability).toBe(1);
    expect(pragmaInt(db, 'user_version')).toBe(RUNWAY_SCHEMA_VERSION);
    expect(readDurabilitySettings(db)).toEqual(REQUIRED);
  });

  it('fails closed, writing nothing, when the settings cannot be established', () => {
    const p = path();
    openRunwayDb(p, { platform: 'darwin' }).close();
    const before = sha(p);
    let err: unknown;
    try {
      openRunwayDb(p, {
        durability: () => {
          throw new DurabilitySettingsError('Durable commits could not be established: fullfsync is 0, required 1');
        },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RunwayDbError);
    expect((err as RunwayDbError).code).toBe('durability-settings');
    expect(sha(p)).toBe(before);
  });

  it('a file that is not SQLite is still refused as before', () => {
    const p = path();
    open(p).close();
    closers.length = 0;
    damageHeader(p);
    expect(() => openRunwayDb(p, { platform: 'darwin' })).toThrow(RunwayDbError);
    try {
      openRunwayDb(p, { platform: 'darwin' });
    } catch (e) {
      expect((e as RunwayDbError).code).not.toBe('durability-settings');
    }
  });

  it('linux: the settings stay as before', () => {
    const db = openRunwayDb(path(), { platform: 'linux' });
    closers.push(() => db.close());
    expect(readDurabilitySettings(db)).toEqual(DEFAULTS);
  });
});

describe.runIf(process.platform === 'darwin')('on this Mac, with no platform override', () => {
  it('both databases open with the macOS settings in force', () => {
    const dir = newDir();
    const state = openStateDb(dir);
    if (state.kind !== 'ready') throw new Error(state.kind);
    closers.push(() => state.db.close());
    const runway = openRunwayDb(join(dir, 'runway-metadata.sqlite'));
    closers.push(() => runway.close());
    const effective = { state: readDurabilitySettings(state.db), runway: readDurabilitySettings(runway) };
    if (process.env.VERMILIAN_DURABILITY_EVIDENCE) {
      writeFileSync(
        process.env.VERMILIAN_DURABILITY_EVIDENCE,
        `${JSON.stringify({ ...effective, journal_mode: state.db.prepare('PRAGMA journal_mode').get(), runtime: process.versions }, null, 2)}\n`,
      );
    }
    expect(effective).toEqual({ state: REQUIRED, runway: REQUIRED });
  });
});
