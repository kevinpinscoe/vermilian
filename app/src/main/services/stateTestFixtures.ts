// Test fixtures for the state database suites (VERM-175). Imported only by
// *.test.ts files.

import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  appendEventRow,
  writeLockRow,
  writeOperationRow,
  writeStepRow,
  type OperationStatus,
} from './stateDb';
import { inImmediateTransaction } from './sqliteStore';

export function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'vermilian-state-'));
}

export interface SeedOperation {
  id: string;
  installationId: string;
  status?: OperationStatus;
  workspaceId?: string | null;
  steps?: number;
  /** Holds the workspace's lock. */
  lock?: boolean;
  updatedAt?: string;
  /** Pads the intent, to make the database span many pages. */
  padding?: number;
}

/** Writes an operation with its steps, a creation event and optionally its workspace lock. */
export function seedOperation(db: DatabaseSync, op: SeedOperation): void {
  const at = op.updatedAt ?? '2026-12-12T10:00:00.000Z';
  inImmediateTransaction(db, () => {
    writeOperationRow(db, {
      operation_id: op.id,
      installation_id: op.installationId,
      kind: 'membership-add',
      owner: 'membership',
      workspace_id: op.workspaceId ?? null,
      tracker_context: 'youtrack:https://tracker.example',
      intent: JSON.stringify({ add: ['DEMO'], pad: 'x'.repeat(op.padding ?? 0) }),
      base_state: JSON.stringify({ members: [] }),
      status: op.status ?? 'pending',
      unresolved_reason: op.status === 'unresolved' ? 'conflict' : null,
      created_at: at,
      updated_at: at,
      compacted_at: null,
    });
    for (let n = 1; n <= (op.steps ?? 2); n++) {
      writeStepRow(db, {
        operation_id: op.id,
        step_no: n,
        description: `step ${n}`,
        status: 'planned',
        outcome: null,
        updated_at: at,
      });
    }
    appendEventRow(db, { operation_id: op.id, at, from_status: null, to_status: op.status ?? 'pending', note: 'created' });
    if (op.lock && op.workspaceId) writeLockRow(db, { workspace_id: op.workspaceId, operation_id: op.id, acquired_at: at });
  });
}

/** Overwrites one whole page (1-based) with filler bytes. */
export function damagePage(path: string, page: number, pageSize = 4096): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.alloc(pageSize, 0x41), 0, pageSize, (page - 1) * pageSize);
  } finally {
    closeSync(fd);
  }
}

/** Overwrites the SQLite header, so the file is no longer recognized as a database. */
export function damageHeader(path: string): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.from('this is not an sqlite header!!!!'), 0, 32, 0);
  } finally {
    closeSync(fd);
  }
}

/** Cuts the file to half its size. */
export function truncateHalf(path: string): void {
  truncateSync(path, Math.floor(statSync(path).size / 2));
}

/** Changes an operation's intent without updating its checksum: a row that fails verification. */
export function tamperOperation(path: string, operationId: string): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare(`UPDATE operation SET intent = '{"tampered":true}' WHERE operation_id = ?`).run(operationId);
  } finally {
    db.close();
  }
}

/** Changes a lock row without updating its checksum. */
export function tamperLock(path: string, workspaceId: string): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare(`UPDATE workspace_lock SET acquired_at = 'tampered' WHERE workspace_id = ?`).run(workspaceId);
  } finally {
    db.close();
  }
}

/**
 * The leaf pages (1-based, left to right) of a rowid table's b-tree, read from
 * the file: what to damage to make some, not all, of its rows unreadable.
 */
export function tableLeafPages(path: string, table: string): number[] {
  const db = new DatabaseSync(path, { readOnly: true });
  let root: number;
  try {
    root = (db.prepare('SELECT rootpage FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table) as { rootpage: number }).rootpage;
  } finally {
    db.close();
  }
  const bytes = readFileSync(path);
  const size = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16);
  const leaves: number[] = [];
  const walk = (page: number) => {
    const base = (page - 1) * size;
    const at = base + (page === 1 ? 100 : 0);
    const type = bytes[at];
    if (type === 0x0d) {
      leaves.push(page);
      return;
    }
    if (type !== 0x05) throw new Error(`page ${page} is not a table b-tree page`);
    const cells = bytes.readUInt16BE(at + 3);
    for (let i = 0; i < cells; i++) walk(bytes.readUInt32BE(base + bytes.readUInt16BE(at + 12 + 2 * i)));
    walk(bytes.readUInt32BE(at + 8));
  };
  walk(root);
  return leaves;
}

/**
 * Leaves `sql` applied only in the database's WAL, as a process that stopped
 * before any checkpoint would (VERM-249): the main file keeps its previous
 * contents and the change exists only in `-wal`. No `-shm` is left; SQLite
 * rebuilds it from the WAL.
 */
export function walOnlyChange(dbPath: string, sql: string, ...params: SQLInputValue[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.prepare(sql).run(...params);
    const main = readFileSync(dbPath);
    const wal = readFileSync(`${dbPath}-wal`);
    db.close();
    writeFileSync(dbPath, main);
    writeFileSync(`${dbPath}-wal`, wal);
    rmSync(`${dbPath}-shm`, { force: true });
  } catch (err) {
    if (db.isOpen) db.close();
    throw err;
  }
}

/**
 * Drops the compatibility table's type and value constraints, as damage to
 * the schema record would, so a test can store a value the table normally
 * refuses (zero, a fraction, text, null). VERM-249 fixtures only.
 */
export function unconstrainCompatibility(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE compatibility_unconstrained (singleton INTEGER PRIMARY KEY, minimum_build, recorded_at TEXT);
      INSERT INTO compatibility_unconstrained SELECT * FROM compatibility;
      DROP TABLE compatibility;
      ALTER TABLE compatibility_unconstrained RENAME TO compatibility;
      COMMIT;
    `);
  } finally {
    db.close();
  }
}
