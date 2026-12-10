// Shared SQLite store utilities (VERM-173, ADR-0014 §4).
//
// The header, migration, verified-copy, online-backup, integrity and
// damaged-file preservation helpers that a Vermilian SQLite store needs,
// factored out of runwayDb.ts so the planned state database
// (`vermilian-state.sqlite`, VERM-175) uses the same code as the Runway
// database instead of a second copy of it.
//
// These helpers hold no store-specific policy: no file names, no schema, no
// error classes and no user-facing messages beyond the generic verification
// failures below. Each store keeps its own error type and wording and maps the
// results onto them, so moving runwayDb.ts onto these helpers changes nothing a
// user or a test can see.
//
// Uses Node's built-in `node:sqlite`; no Electron import, so it runs under
// vitest. Callers pass every path.

import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

// ─── Pragmas and schema inspection ──────────────────────────────────────────

/** The first column of `PRAGMA <name>`'s first row, or undefined when it returns no row. */
export function pragmaValue(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return row ? Object.values(row)[0] : undefined;
}

/** `PRAGMA <name>` as a number (0 when it returns no row). */
export function pragmaInt(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return Number(row ? Object.values(row)[0] : 0);
}

/** Number of objects (tables, indexes, views, triggers) in the schema. */
export function schemaObjectCount(db: DatabaseSync): number {
  const row = db.prepare('SELECT count(*) AS n FROM sqlite_schema').get() as { n: number };
  return Number(row.n);
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/** The tables in `tables` that the database does not have, in the given order. */
export function missingTables(db: DatabaseSync, tables: readonly string[]): string[] {
  return tables.filter((t) => !hasTable(db, t));
}

/** Row count of one table. `table` must be a trusted identifier, never user input. */
export function tableRowCount(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

// ─── Header classification ──────────────────────────────────────────────────

/**
 * What an open database's header says about it, for a store identified by
 * `applicationId` whose current schema is `currentVersion`:
 *
 * - `empty`: application_id and user_version both 0 and no schema objects; the
 *   store may create its schema;
 * - `foreign`: some other SQLite database (another application_id, or an
 *   unstamped file that already has objects);
 * - `newer`: written by a newer schema than this build supports; refuse;
 *   never reset, migrate or repair it;
 * - `unversioned`: the store's application_id with user_version 0, so an
 *   incomplete schema;
 * - `older`: a known older version, which may need a migration;
 * - `current`: the current version.
 *
 * Reading the header never modifies the file.
 */
export type StoreHeader =
  | { kind: 'empty' }
  | { kind: 'foreign' }
  | { kind: 'newer'; version: number }
  | { kind: 'unversioned' }
  | { kind: 'older'; version: number }
  | { kind: 'current'; version: number };

export function classifyHeader(db: DatabaseSync, applicationId: number, currentVersion: number): StoreHeader {
  const appId = pragmaInt(db, 'application_id');
  const version = pragmaInt(db, 'user_version');
  if (appId === 0 && version === 0) {
    return schemaObjectCount(db) > 0 ? { kind: 'foreign' } : { kind: 'empty' };
  }
  if (appId !== applicationId) return { kind: 'foreign' };
  if (version > currentVersion) return { kind: 'newer', version };
  if (version < 1) return { kind: 'unversioned' };
  if (version < currentVersion) return { kind: 'older', version };
  return { kind: 'current', version };
}

/** True when `err` is SQLite reporting that a file is not a database at all. */
export function isNotADatabaseError(err: unknown): boolean {
  return err instanceof Error && /not a database/i.test(err.message);
}

// ─── Migration ──────────────────────────────────────────────────────────────

/**
 * Runs `migrate` inside `BEGIN IMMEDIATE`, which takes the write lock before
 * anything is read, so two openers cannot both create or migrate the schema.
 * `migrate` must re-check the header itself, under the lock. Commits when it
 * returns, rolls back and rethrows when it throws.
 *
 * VACUUM INTO cannot run inside a transaction, so a pre-migration copy
 * (`writeVerifiedCopy`) is taken before calling this.
 */
export function inImmediateTransaction<T>(db: DatabaseSync, migrate: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = migrate();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ─── Verified copies (VACUUM INTO) ──────────────────────────────────────────

export interface CopyExpectations {
  /** The application_id the copy must carry. */
  applicationId: number;
  /** The user_version the copy must carry. */
  userVersion: number;
  /** Tables whose row counts must equal the live database's. */
  tables: readonly string[];
}

/**
 * Checks a copy against the live database it was taken from: integrity_check
 * passes, the application_id and user_version are as expected, and every
 * listed table holds the same number of rows. Opens the copy read-only and
 * throws a plain Error naming the first difference.
 */
export function verifyCopyAgainstLive(copyPath: string, live: DatabaseSync, expect: CopyExpectations): void {
  const copy = new DatabaseSync(copyPath, { readOnly: true });
  try {
    const integrity = copy.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
    if (Object.values(integrity)[0] !== 'ok') throw new Error('integrity_check failed');
    if (pragmaInt(copy, 'application_id') !== expect.applicationId) {
      throw new Error('copy has the wrong application_id');
    }
    if (pragmaInt(copy, 'user_version') !== expect.userVersion) {
      throw new Error(`copy is not schema v${expect.userVersion}`);
    }
    for (const table of expect.tables) {
      const want = tableRowCount(live, table);
      const got = tableRowCount(copy, table);
      if (got !== want) throw new Error(`copy holds ${got} ${table} rows, the database ${want}`);
    }
  } finally {
    copy.close();
  }
}

export interface VerifiedCopyOptions {
  /** Directory the copy is written to; created if missing. */
  dir: string;
  /** File name for a given attempt; `sequence` starts at 1 and must give a new name each time. */
  fileName: (sequence: number) => string;
  /** Throws when the written copy is not acceptable. */
  verify: (copyPath: string, live: DatabaseSync) => void;
  /** Attempts before giving up (default 1000). */
  maxAttempts?: number;
}

/**
 * Writes a consistent copy of the open database with VACUUM INTO, under a name
 * nothing else holds, and verifies it. VACUUM INTO refuses an existing
 * destination, so a name taken in a race moves on to the next sequence number
 * and nothing is ever overwritten. A copy that fails verification is removed.
 * Returns the copy's path; throws the underlying error on any failure, for the
 * caller to wrap in its own error type.
 */
export function writeVerifiedCopy(db: DatabaseSync, opts: VerifiedCopyOptions): string {
  mkdirSync(opts.dir, { recursive: true });
  const attempts = opts.maxAttempts ?? 1000;
  for (let sequence = 1; sequence <= attempts; sequence++) {
    const copyPath = join(opts.dir, opts.fileName(sequence));
    if (existsSync(copyPath)) continue;
    try {
      db.prepare('VACUUM INTO ?').run(copyPath);
    } catch (err) {
      if (existsSync(copyPath) && /exists/i.test(String(err))) continue;
      throw err;
    }
    try {
      opts.verify(copyPath, db);
    } catch (err) {
      rmSync(copyPath, { force: true });
      throw err;
    }
    return copyPath;
  }
  throw new Error(`no free file name in ${opts.dir}`);
}

// ─── Online backup with verification ────────────────────────────────────────

/** Removes a SQLite file and any side files it may have left. */
export function removeDatabaseFiles(path: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    rmSync(path + suffix, { force: true });
  }
}

export interface VerifiedBackupOptions {
  /** Pages copied per step of the online backup (node:sqlite `rate`). */
  rate?: number;
  /** Throws when the written backup is not acceptable; it is opened by the caller as it chooses. */
  verify: (backupPath: string) => void;
}

/**
 * Copies the open database `source` to `destination` with SQLite's online
 * backup API, then runs `verify` on the result. `destination` must not exist.
 * On any failure the destination and its side files are removed and the error
 * is rethrown. Resolves with the number of pages copied.
 *
 * This writes and verifies a backup; it does not publish it. Durable
 * publication (sync, atomic rename, directory sync, ADR-0014 §5) belongs to the
 * store that counts the backup.
 */
export async function writeVerifiedBackup(
  source: DatabaseSync,
  destination: string,
  opts: VerifiedBackupOptions,
): Promise<number> {
  if (existsSync(destination)) throw new Error(`A file already exists at ${destination}`);
  try {
    const pages = await backup(source, destination, opts.rate === undefined ? {} : { rate: opts.rate });
    opts.verify(destination);
    return pages;
  } catch (err) {
    removeDatabaseFiles(destination);
    throw err;
  }
}

// ─── Integrity checks ───────────────────────────────────────────────────────

export interface IntegrityResult {
  ok: boolean;
  /** The rows SQLite returned: `['ok']` when intact, otherwise the problems found. */
  messages: string[];
}

/** True when `err` is SQLite reporting a damaged ("malformed" or corrupt) database. */
export function isCorruptionError(err: unknown): boolean {
  return err instanceof Error && /malformed|corrupt/i.test(err.message);
}

/**
 * Runs `PRAGMA quick_check` (fast, the default) or `PRAGMA integrity_check`
 * (thorough) and reports the result. Damage is reported, not thrown, whether
 * SQLite lists it as rows or aborts the check with a corruption error (some
 * damage stops the check before it can list anything). Any other error, such
 * as a file that is not a database at all, is rethrown.
 */
export function checkIntegrity(db: DatabaseSync, mode: 'quick' | 'full' = 'quick'): IntegrityResult {
  const pragma = mode === 'quick' ? 'quick_check' : 'integrity_check';
  let rows: Record<string, unknown>[];
  try {
    rows = db.prepare(`PRAGMA ${pragma}`).all() as Record<string, unknown>[];
  } catch (err) {
    if (isCorruptionError(err)) return { ok: false, messages: [(err as Error).message] };
    throw err;
  }
  const messages = rows.map((row) => String(Object.values(row)[0]));
  return { ok: messages.length === 1 && messages[0] === 'ok', messages };
}

// ─── Damaged-file preservation ──────────────────────────────────────────────

/** `YYYYMMDDTHHMMSSZ`, in UTC. */
export function utcStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export interface PreservedDatabase {
  /** The directory the files were copied into. */
  dir: string;
  /** The files copied, as absolute paths in `dir`. */
  files: string[];
}

/**
 * Copies a damaged database file, with its `-wal`, `-shm` and `-journal` side
 * files where present, into a new directory `<root>/<UTC stamp>[-N]/`. The
 * originals are never modified, moved or deleted, and nothing already in
 * `root` is overwritten: an existing stamp directory moves on to the next
 * suffix. The caller must close its handle on the database first, so the copy
 * is not taken mid-write. Throws if the main file is missing or a copy fails;
 * a partly written directory is left in place for inspection.
 */
export function preserveDamagedDatabase(path: string, root: string, now: Date = new Date()): PreservedDatabase {
  if (!existsSync(path)) throw new Error(`No database to preserve at ${path}`);
  mkdirSync(root, { recursive: true });
  const stamp = utcStamp(now);
  let dir = '';
  for (let sequence = 1; sequence <= 1000; sequence++) {
    const candidate = join(root, sequence === 1 ? stamp : `${stamp}-${sequence}`);
    try {
      mkdirSync(candidate);
      dir = candidate;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  if (!dir) throw new Error(`no free directory name in ${root}`);
  const files: string[] = [];
  const base = path.split(/[\\/]/).pop() as string;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const source = path + suffix;
    if (!existsSync(source)) continue;
    const target = join(dir, base + suffix);
    copyFileSync(source, target, fsConstants.COPYFILE_EXCL);
    files.push(target);
  }
  return { dir, files };
}
