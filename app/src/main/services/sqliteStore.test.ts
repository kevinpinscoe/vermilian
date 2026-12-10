// Shared SQLite store utilities (VERM-173): the helpers on fresh, older (v1),
// newer-schema, foreign, unversioned, not-SQLite and damaged files. The
// Runway's own behaviour through these helpers is covered, unchanged, by
// runwayDb.test.ts and the other Runway suites.

import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkIntegrity,
  classifyHeader,
  hasTable,
  inImmediateTransaction,
  isCorruptionError,
  isNotADatabaseError,
  missingTables,
  pragmaInt,
  pragmaValue,
  preserveDamagedDatabase,
  removeDatabaseFiles,
  schemaObjectCount,
  tableRowCount,
  utcStamp,
  verifyCopyAgainstLive,
  writeVerifiedBackup,
  writeVerifiedCopy,
} from './sqliteStore';

/** A test store's identity, deliberately not the Runway's. */
const APP_ID = 0x5445_5354; // "TEST"
const CURRENT = 2;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vermilian-sqlitestore-test-'));
  dbPath = join(dir, 'store.sqlite');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a store file at `version` with an `item` table holding `rows` rows. */
function writeStore(path: string, version: number, rows = 3, appId = APP_ID): void {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, v TEXT NOT NULL) STRICT');
  const ins = db.prepare('INSERT INTO item (v) VALUES (?)');
  for (let i = 0; i < rows; i++) ins.run(`value-${i}`);
  db.exec(`PRAGMA application_id = ${appId}`);
  db.exec(`PRAGMA user_version = ${version}`);
  db.close();
}

/** A store large enough to span many pages, with an index. */
function writeLargeStore(path: string): void {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA page_size = 4096');
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE INDEX item_v ON item (v);');
  const ins = db.prepare('INSERT INTO item (v) VALUES (?)');
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i++) ins.run(`value-${i}-${'x'.repeat(40)}`);
  db.exec('COMMIT');
  db.exec(`PRAGMA application_id = ${APP_ID}`);
  db.exec(`PRAGMA user_version = ${CURRENT}`);
  db.close();
}

/** Overwrites one whole page (1-based) with filler bytes. */
function damagePage(path: string, page: number, pageSize = 4096): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.alloc(pageSize, 0x41), 0, pageSize, (page - 1) * pageSize);
  } finally {
    closeSync(fd);
  }
}

function withDb<T>(path: string, fn: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(path, { readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('pragmas and schema inspection', () => {
  it('reads pragmas, objects, tables and row counts', () => {
    writeStore(dbPath, CURRENT, 5);
    withDb(dbPath, (db) => {
      expect(pragmaInt(db, 'application_id')).toBe(APP_ID);
      expect(pragmaValue(db, 'user_version')).toBe(CURRENT);
      expect(schemaObjectCount(db)).toBe(1);
      expect(hasTable(db, 'item')).toBe(true);
      expect(hasTable(db, 'nope')).toBe(false);
      expect(missingTables(db, ['item', 'a', 'b'])).toEqual(['a', 'b']);
      expect(tableRowCount(db, 'item')).toBe(5);
    });
  });
});

describe('classifyHeader', () => {
  const classify = (path: string) => withDb(path, (db) => classifyHeader(db, APP_ID, CURRENT));

  it('a fresh (missing) file is empty, and classifying it writes nothing', () => {
    expect(classify(dbPath)).toEqual({ kind: 'empty' });
    expect(statSync(dbPath).size).toBe(0);
  });

  it('an older version, the current version and a newer version', () => {
    writeStore(dbPath, 1);
    expect(classify(dbPath)).toEqual({ kind: 'older', version: 1 });
    rmSync(dbPath);
    writeStore(dbPath, CURRENT);
    expect(classify(dbPath)).toEqual({ kind: 'current', version: CURRENT });
    rmSync(dbPath);
    writeStore(dbPath, CURRENT + 1);
    expect(classify(dbPath)).toEqual({ kind: 'newer', version: CURRENT + 1 });
  });

  it('never changes a newer-schema file', () => {
    writeStore(dbPath, 9);
    const before = readFileSync(dbPath);
    expect(classify(dbPath)).toEqual({ kind: 'newer', version: 9 });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('another application_id, and an unstamped file with objects, are foreign', () => {
    writeStore(dbPath, CURRENT, 1, 0x1234_5678);
    expect(classify(dbPath)).toEqual({ kind: 'foreign' });
    rmSync(dbPath);
    writeStore(dbPath, 0, 1, 0);
    expect(classify(dbPath)).toEqual({ kind: 'foreign' });
  });

  it('a version stamped without an application_id is foreign', () => {
    writeStore(dbPath, 1, 1, 0);
    expect(classify(dbPath)).toEqual({ kind: 'foreign' });
  });

  it("the store's application_id with no version is unversioned", () => {
    writeStore(dbPath, 0);
    expect(classify(dbPath)).toEqual({ kind: 'unversioned' });
  });

  it('a file that is not SQLite throws a not-a-database error', () => {
    writeFileSync(dbPath, 'this is not a database, just text that is long enough to matter. '.repeat(20));
    let caught: unknown;
    try {
      classify(dbPath);
    } catch (err) {
      caught = err;
    }
    expect(isNotADatabaseError(caught)).toBe(true);
  });
});

describe('inImmediateTransaction', () => {
  it('commits what the callback did and returns its result', () => {
    writeStore(dbPath, 1);
    const result = withDb(dbPath, (db) =>
      inImmediateTransaction(db, () => {
        db.exec('CREATE TABLE added (x INTEGER)');
        db.exec('PRAGMA user_version = 2');
        return 'done';
      }),
    );
    expect(result).toBe('done');
    withDb(dbPath, (db) => {
      expect(hasTable(db, 'added')).toBe(true);
      expect(pragmaInt(db, 'user_version')).toBe(2);
    });
  });

  it('rolls everything back and rethrows when the callback throws', () => {
    writeStore(dbPath, 1);
    expect(() =>
      withDb(dbPath, (db) =>
        inImmediateTransaction(db, () => {
          db.exec('CREATE TABLE added (x INTEGER)');
          db.exec('PRAGMA user_version = 2');
          throw new Error('boom');
        }),
      ),
    ).toThrow('boom');
    withDb(dbPath, (db) => {
      expect(hasTable(db, 'added')).toBe(false);
      expect(pragmaInt(db, 'user_version')).toBe(1);
    });
  });

  it('holds the write lock, so a second writer cannot start', () => {
    writeStore(dbPath, 1);
    const other = new DatabaseSync(dbPath, { timeout: 0 });
    try {
      withDb(dbPath, (db) =>
        inImmediateTransaction(db, () => {
          expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
        }),
      );
    } finally {
      other.close();
    }
  });
});

describe('verified copies (VACUUM INTO)', () => {
  const expectV1 = { applicationId: APP_ID, userVersion: 1, tables: ['item'] } as const;

  it('writes and verifies a copy of a v1 store', () => {
    writeStore(dbPath, 1, 4);
    const backups = join(dir, 'backups');
    const copy = withDb(dbPath, (db) =>
      writeVerifiedCopy(db, {
        dir: backups,
        fileName: (n) => `copy-${n}.sqlite`,
        verify: (p, live) => verifyCopyAgainstLive(p, live, expectV1),
      }),
    );
    expect(copy).toBe(join(backups, 'copy-1.sqlite'));
    withDb(copy, (c) => expect(tableRowCount(c, 'item')).toBe(4), true);
  });

  it('never overwrites: an existing name moves on to the next sequence', () => {
    writeStore(dbPath, 1);
    const backups = join(dir, 'backups');
    mkdirSync(backups);
    writeFileSync(join(backups, 'copy-1.sqlite'), 'keep me');
    const copy = withDb(dbPath, (db) =>
      writeVerifiedCopy(db, { dir: backups, fileName: (n) => `copy-${n}.sqlite`, verify: () => undefined }),
    );
    expect(copy).toBe(join(backups, 'copy-2.sqlite'));
    expect(readFileSync(join(backups, 'copy-1.sqlite'), 'utf8')).toBe('keep me');
  });

  it('removes a copy that fails verification and rethrows', () => {
    writeStore(dbPath, 1);
    const backups = join(dir, 'backups');
    expect(() =>
      withDb(dbPath, (db) =>
        writeVerifiedCopy(db, {
          dir: backups,
          fileName: (n) => `copy-${n}.sqlite`,
          verify: () => {
            throw new Error('rejected');
          },
        }),
      ),
    ).toThrow('rejected');
    expect(readdirSync(backups)).toEqual([]);
  });

  it('gives up when no name is free', () => {
    writeStore(dbPath, 1);
    const backups = join(dir, 'backups');
    mkdirSync(backups);
    writeFileSync(join(backups, 'same.sqlite'), 'x');
    expect(() =>
      withDb(dbPath, (db) =>
        writeVerifiedCopy(db, { dir: backups, fileName: () => 'same.sqlite', verify: () => undefined, maxAttempts: 3 }),
      ),
    ).toThrow(/no free file name/);
  });

  it('verifyCopyAgainstLive names each kind of difference', () => {
    writeStore(dbPath, 1, 3);
    const other = join(dir, 'other.sqlite');
    withDb(dbPath, (live) => {
      writeStore(other, 1, 3, 0x1234_5678);
      expect(() => verifyCopyAgainstLive(other, live, expectV1)).toThrow('copy has the wrong application_id');
      rmSync(other);
      writeStore(other, 2, 3);
      expect(() => verifyCopyAgainstLive(other, live, expectV1)).toThrow('copy is not schema v1');
      rmSync(other);
      writeStore(other, 1, 2);
      expect(() => verifyCopyAgainstLive(other, live, expectV1)).toThrow('copy holds 2 item rows, the database 3');
      rmSync(other);
      writeStore(other, 1, 3);
      expect(() => verifyCopyAgainstLive(other, live, expectV1)).not.toThrow();
    });
  });

  it('verifyCopyAgainstLive refuses a damaged copy', () => {
    writeLargeStore(dbPath);
    const copy = join(dir, 'copy.sqlite');
    withDb(dbPath, (db) => db.prepare('VACUUM INTO ?').run(copy));
    damagePage(copy, Math.floor(statSync(copy).size / 4096) - 2);
    withDb(dbPath, (live) => {
      expect(() =>
        verifyCopyAgainstLive(copy, live, { applicationId: APP_ID, userVersion: CURRENT, tables: ['item'] }),
      ).toThrow(/integrity_check failed|malformed/);
    });
  });
});

describe('writeVerifiedBackup (online backup)', () => {
  it('copies a live store and runs the verification on the result', async () => {
    writeStore(dbPath, CURRENT, 7);
    const dest = join(dir, 'backup.sqlite');
    const source = new DatabaseSync(dbPath);
    try {
      let verified = false;
      const pages = await writeVerifiedBackup(source, dest, {
        rate: 1,
        verify: (p) => {
          withDb(p, (c) => {
            expect(checkIntegrity(c, 'full').ok).toBe(true);
            expect(pragmaInt(c, 'application_id')).toBe(APP_ID);
            expect(tableRowCount(c, 'item')).toBe(7);
          }, true);
          verified = true;
        },
      });
      expect(verified).toBe(true);
      expect(pages).toBeGreaterThan(0);
      expect(existsSync(dest)).toBe(true);
    } finally {
      source.close();
    }
  });

  it('removes the backup and rethrows when verification fails', async () => {
    writeStore(dbPath, CURRENT);
    const dest = join(dir, 'backup.sqlite');
    const source = new DatabaseSync(dbPath);
    try {
      await expect(
        writeVerifiedBackup(source, dest, {
          verify: () => {
            throw new Error('not acceptable');
          },
        }),
      ).rejects.toThrow('not acceptable');
      expect(['', '-journal', '-wal', '-shm'].some((s) => existsSync(dest + s))).toBe(false);
    } finally {
      source.close();
    }
  });

  it('refuses an existing destination without touching it', async () => {
    writeStore(dbPath, CURRENT);
    const dest = join(dir, 'backup.sqlite');
    writeFileSync(dest, 'keep me');
    const source = new DatabaseSync(dbPath);
    try {
      await expect(writeVerifiedBackup(source, dest, { verify: () => undefined })).rejects.toThrow(/already exists/);
      expect(readFileSync(dest, 'utf8')).toBe('keep me');
    } finally {
      source.close();
    }
  });

  it('removeDatabaseFiles removes the file and its side files only', () => {
    for (const s of ['', '-journal', '-wal', '-shm']) writeFileSync(dbPath + s, 'x');
    writeFileSync(join(dir, 'other.sqlite'), 'x');
    removeDatabaseFiles(dbPath);
    expect(readdirSync(dir)).toEqual(['other.sqlite']);
  });
});

describe('checkIntegrity', () => {
  it('reports an intact store as ok in both modes', () => {
    writeLargeStore(dbPath);
    withDb(dbPath, (db) => {
      expect(checkIntegrity(db)).toEqual({ ok: true, messages: ['ok'] });
      expect(checkIntegrity(db, 'full')).toEqual({ ok: true, messages: ['ok'] });
    }, true);
  });

  it('reports damage instead of throwing, whether SQLite lists it or aborts the check', () => {
    writeLargeStore(dbPath);
    const pages = statSync(dbPath).size / 4096;
    // A page in the middle (listed as problems by quick_check) and a page near
    // the start (SQLite aborts with "malformed"): both must come back not ok.
    for (const page of [Math.floor(pages * 0.4), 2]) {
      const copy = join(dir, `damaged-${page}.sqlite`);
      writeFileSync(copy, readFileSync(dbPath));
      damagePage(copy, page);
      withDb(copy, (db) => {
        for (const mode of ['quick', 'full'] as const) {
          const result = checkIntegrity(db, mode);
          expect(result.ok).toBe(false);
          expect(result.messages.length).toBeGreaterThan(0);
          expect(result.messages).not.toEqual(['ok']);
        }
      }, true);
    }
  });

  it('rethrows for a file that is not a database at all', () => {
    writeFileSync(dbPath, 'plain text, not SQLite. '.repeat(50));
    expect(() => withDb(dbPath, (db) => checkIntegrity(db), true)).toThrow(/not a database/i);
  });

  it('isCorruptionError recognises only corruption', () => {
    expect(isCorruptionError(new Error('database disk image is malformed'))).toBe(true);
    expect(isCorruptionError(new Error('file is not a database'))).toBe(false);
    expect(isCorruptionError('malformed')).toBe(false);
  });
});

describe('preserveDamagedDatabase', () => {
  const NOW = new Date('2026-12-10T19:30:05.123Z');

  it('utcStamp is YYYYMMDDTHHMMSSZ in UTC', () => {
    expect(utcStamp(NOW)).toBe('20261210T193005Z');
  });

  it('copies the file and its side files into a new stamped directory, leaving the originals', () => {
    writeLargeStore(dbPath);
    damagePage(dbPath, 2);
    writeFileSync(dbPath + '-wal', 'wal bytes');
    writeFileSync(dbPath + '-shm', 'shm bytes');
    const original = readFileSync(dbPath);
    const root = join(dir, 'state-damaged');
    const preserved = preserveDamagedDatabase(dbPath, root, NOW);
    expect(preserved.dir).toBe(join(root, '20261210T193005Z'));
    expect(preserved.files.map((f) => f.slice(preserved.dir.length + 1))).toEqual([
      'store.sqlite',
      'store.sqlite-wal',
      'store.sqlite-shm',
    ]);
    expect(readFileSync(preserved.files[0]).equals(original)).toBe(true);
    expect(readFileSync(preserved.files[1], 'utf8')).toBe('wal bytes');
    // Originals untouched.
    expect(readFileSync(dbPath).equals(original)).toBe(true);
    expect(readFileSync(dbPath + '-wal', 'utf8')).toBe('wal bytes');
  });

  it('never overwrites an earlier preservation at the same time', () => {
    writeStore(dbPath, CURRENT);
    const root = join(dir, 'state-damaged');
    const first = preserveDamagedDatabase(dbPath, root, NOW);
    writeFileSync(first.files[0], 'earlier evidence');
    const second = preserveDamagedDatabase(dbPath, root, NOW);
    expect(second.dir).toBe(join(root, '20261210T193005Z-2'));
    expect(readFileSync(first.files[0], 'utf8')).toBe('earlier evidence');
  });

  it('refuses when there is nothing to preserve', () => {
    expect(() => preserveDamagedDatabase(join(dir, 'missing.sqlite'), join(dir, 'state-damaged'), NOW)).toThrow(
      /No database to preserve/,
    );
  });

  it('preserves a file that is not SQLite at all, byte for byte', () => {
    writeFileSync(dbPath, 'garbage');
    const preserved = preserveDamagedDatabase(dbPath, join(dir, 'state-damaged'), NOW);
    expect(readFileSync(preserved.files[0], 'utf8')).toBe('garbage');
  });
});
