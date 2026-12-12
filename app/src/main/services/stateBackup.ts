// State database backups: durable publication, inventory and retention
// (ADR-0014 §5–§7, VERM-175).
//
// A backup counts only once it is durably published:
//   1. copy: the online backup() API (or, before a migration, VACUUM INTO)
//      to a private temporary file in `state-backups/`;
//   2. integrity: `PRAGMA integrity_check` passes;
//   3. read-back: the journal row counts match the live database, every
//      journal row's checksum verifies, and a named operation's rows read
//      back with the same checksums as the live ones;
//   4. fsync: the file is flushed;
//   5. rename: it is atomically given its final name (never over another);
//   6. directory-sync: the directory is flushed, where the platform allows.
// A failure at any step removes everything that step and the ones before it
// wrote, so no partial backup is ever counted. A passing integrity check is
// never taken as proof that a file survives power loss.
//
// Retention (approved by Kevin, 2026-12-04): daily and boundary backups 14
// days, pre-migration and pre-recovery backups 90 days, and a backup holding
// the newest recoverable copy of an unfinished operation is never removed
// automatically. Retention never runs while the journal cannot be read,
// because it could not then tell which backups are protected.

import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { directorySyncSupported, fsyncDirectory, fsyncDirectoryAsync, fsyncFile, fsyncFileAsync } from './stateFiles';
import {
  JOURNAL_TABLES,
  UNFINISHED_STATUSES,
  readOperation,
  verifyJournalChecksums,
  writeOperationRow,
  type OperationRow,
} from './stateDb';
import { checkIntegrity, removeDatabaseFiles, tableRowCount, utcStamp } from './sqliteStore';

export const BACKUP_KINDS = ['daily', 'boundary', 'pre-migration', 'pre-recovery'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** Days each kind is kept, unless it is protected. */
export const BACKUP_RETENTION_DAYS: Readonly<Record<BackupKind, number>> = {
  daily: 14,
  boundary: 14,
  'pre-migration': 90,
  'pre-recovery': 90,
};

/** Days a `completed` operation is kept in full before it is compacted. */
export const COMPLETED_OPERATION_DAYS = 90;

export const PUBLICATION_STEPS = ['copy', 'integrity', 'read-back', 'fsync', 'rename', 'directory-sync'] as const;
export type PublicationStep = (typeof PUBLICATION_STEPS)[number];

export class StateBackupError extends Error {
  constructor(
    readonly step: PublicationStep,
    message: string,
  ) {
    super(message);
    this.name = 'StateBackupError';
  }
}

export interface PublishOptions {
  dir: string;
  kind: BackupKind;
  /** The installation writing the backup, recorded inside it. */
  installationId: string;
  now?: () => Date;
  /** For a boundary backup: the operation whose rows must read back. */
  operationId?: string;
  platform?: NodeJS.Platform;
  /** Pages per step of the online backup. */
  rate?: number;
  /** Fault injection (tests only): called at the start of each step; a throw fails that step. */
  faults?: Partial<Record<PublicationStep, () => void>>;
}

export interface PublishedBackup {
  path: string;
  name: string;
  kind: BackupKind;
  takenAt: string;
  bytes: number;
  /** False on Windows, where the directory cannot be flushed after the rename (VERM-169). */
  directorySynced: boolean;
}

const NAME = /^vermilian-state-(daily|boundary|pre-migration|pre-recovery)-(\d{8}T\d{6}Z)(?:-(\d+))?\.sqlite$/;

/** `vermilian-state-<kind>-<UTC stamp>[-N].sqlite`. */
export function backupFileName(kind: BackupKind, now: Date, sequence = 1): string {
  return `vermilian-state-${kind}-${utcStamp(now)}${sequence > 1 ? `-${sequence}` : ''}.sqlite`;
}

/** The kind and time a published backup's name records, or null for any other file. */
export function parseBackupName(name: string): { kind: BackupKind; takenAt: Date } | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const s = m[2];
  const takenAt = new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
  return { kind: m[1] as BackupKind, takenAt };
}

// ─── Publication ────────────────────────────────────────────────────────────

/**
 * Writes a backup of the live database and durably publishes it. Must run
 * where no other write to `live` can interleave (the state store's gate), so
 * the row counts compared are those the copy was taken at.
 */
export async function publishStateBackup(live: DatabaseSync, opts: PublishOptions): Promise<PublishedBackup> {
  const tmp = prepareTemp(opts.dir);
  let step: PublicationStep = 'copy';
  try {
    opts.faults?.copy?.();
    await backup(live, tmp, opts.rate === undefined ? {} : { rate: opts.rate });
    // The flushes run off the event loop, so a slow disk does not freeze the app.
    return await publishTemp(live, tmp, opts, (s) => (step = s), { file: fsyncFileAsync, dir: fsyncDirectoryAsync });
  } catch (err) {
    removeDatabaseFiles(tmp);
    if (err instanceof StateBackupError) throw err;
    throw new StateBackupError(step, `The state backup failed at ${step}: ${(err as Error).message}`);
  }
}

/**
 * The same publication, synchronously, from a VACUUM INTO copy: used for the
 * pre-migration backup, which must be taken before the migration transaction
 * starts and outside any transaction.
 */
export function publishStateCopySync(live: DatabaseSync, opts: PublishOptions): PublishedBackup {
  const tmp = prepareTemp(opts.dir);
  let step: PublicationStep = 'copy';
  try {
    opts.faults?.copy?.();
    live.prepare('VACUUM INTO ?').run(tmp);
    return publishTemp(live, tmp, opts, (s) => (step = s), { file: fsyncFile, dir: fsyncDirectory });
  } catch (err) {
    removeDatabaseFiles(tmp);
    if (err instanceof StateBackupError) throw err;
    throw new StateBackupError(step, `The state backup failed at ${step}: ${(err as Error).message}`);
  }
}

function prepareTemp(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`);
}

/** Removes temporary files a crashed publication left behind. They were never counted. */
export function removeAbandonedTemps(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith('.tmp-')) continue;
    rmSync(join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

interface Flush<R> {
  file: (path: string) => R;
  dir: (path: string) => R;
}

// Steps 2–6, from a written temporary copy. Generic over the flushes, so the
// same code runs synchronously (pre-migration, before the migration starts)
// or with asynchronous flushes (every other backup).
function publishTemp(live: DatabaseSync, tmp: string, opts: PublishOptions, at: (step: PublicationStep) => void, flush: Flush<void>): PublishedBackup;
function publishTemp(
  live: DatabaseSync,
  tmp: string,
  opts: PublishOptions,
  at: (step: PublicationStep) => void,
  flush: Flush<Promise<void>>,
): Promise<PublishedBackup>;
function publishTemp(
  live: DatabaseSync,
  tmp: string,
  opts: PublishOptions,
  at: (step: PublicationStep) => void,
  flush: Flush<void | Promise<void>>,
): PublishedBackup | Promise<PublishedBackup> {
  const now = (opts.now ?? (() => new Date()))();
  const takenAt = now.toISOString();

  // A single self-contained file (no -wal beside it), with what it is recorded inside.
  const copy = new DatabaseSync(tmp);
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
    copy
      .prepare('INSERT OR REPLACE INTO backup_meta (singleton, kind, taken_at, installation_id, operation_id) VALUES (1, ?, ?, ?, ?)')
      .run(opts.kind, takenAt, opts.installationId, opts.operationId ?? null);
  } finally {
    copy.close();
  }

  at('integrity');
  opts.faults?.integrity?.();
  const check = new DatabaseSync(tmp, { readOnly: true });
  try {
    const integrity = checkIntegrity(check, 'full');
    if (!integrity.ok) throw new Error(`integrity_check failed: ${integrity.messages.slice(0, 3).join('; ')}`);

    at('read-back');
    opts.faults?.['read-back']?.();
    verifyReadBack(check, live, opts.operationId);
  } finally {
    check.close();
  }

  at('fsync');
  opts.faults?.fsync?.();
  const afterFileFlush = (): PublishedBackup | Promise<PublishedBackup> => {
    at('rename');
    opts.faults?.rename?.();
    const { name, path } = linkToFreeName(tmp, opts.dir, opts.kind, now);
    rmSync(tmp, { force: true });

    at('directory-sync');
    const synced = directorySyncSupported(opts.platform);
    // Not durably published, so it must not count: take it back.
    const unpublish = (err: unknown): never => {
      rmSync(path, { force: true });
      throw err;
    };
    const done = (): PublishedBackup => ({ path, name, kind: opts.kind, takenAt, bytes: statSync(path).size, directorySynced: synced });
    try {
      opts.faults?.['directory-sync']?.();
      const flushed = synced ? flush.dir(opts.dir) : undefined;
      if (flushed instanceof Promise) return flushed.then(done, unpublish);
    } catch (err) {
      unpublish(err);
    }
    return done();
  };
  const fileFlushed = flush.file(tmp);
  return fileFlushed instanceof Promise ? fileFlushed.then(afterFileFlush) : afterFileFlush();
}

// link() refuses an existing name, so publication never replaces a backup.
function linkToFreeName(tmp: string, dir: string, kind: BackupKind, now: Date): { name: string; path: string } {
  for (let sequence = 1; sequence <= 1000; sequence++) {
    const name = backupFileName(kind, now, sequence);
    const path = join(dir, name);
    try {
      linkSync(tmp, path);
      return { name, path };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`no free backup name in ${dir}`);
}

/**
 * The read-back (ADR-0014 §5, §6): the backup's journal row counts equal the
 * live database's; the named operation's rows, and those of every unfinished
 * operation, read back with exactly the live rows' checksums; and every
 * workspace lock row passes its checksum. Rows of finished operations are not
 * re-verified here (the copy is page-for-page, the live journal is verified
 * when it opens, and every row is verified again before any restore), which
 * keeps a boundary backup of a large journal fast.
 */
export function verifyReadBack(copy: DatabaseSync, live: DatabaseSync, operationId?: string): void {
  for (const table of JOURNAL_TABLES) {
    const want = tableRowCount(live, table);
    const got = tableRowCount(copy, table);
    if (got !== want) throw new Error(`the backup holds ${got} ${table} rows, the database ${want}`);
  }
  const ids = new Set(unfinishedOperationIds(live));
  if (operationId !== undefined) ids.add(operationId);
  for (const id of ids) {
    const inLive = readOperation(live, id);
    const inCopy = readOperation(copy, id);
    if (!inLive) throw new Error(`operation ${id} is not in the database`);
    if (!inCopy) throw new Error(`operation ${id} is not in the backup`);
    if (inCopy.checksums.join() !== inLive.checksums.join()) {
      throw new Error(`operation ${id}'s rows in the backup differ from the database`);
    }
  }
  if (verifyJournalChecksums(copy, ['workspace_lock']).length > 0) {
    throw new Error('a workspace lock row in the backup fails its checksum');
  }
}

// ─── Inventory ──────────────────────────────────────────────────────────────

export interface BackupEntry {
  name: string;
  path: string;
  kind: BackupKind;
  /** From the name this program gave it; used for retention only, never to choose a restore. */
  takenAt: Date;
  bytes: number;
}

/** Published backups, newest first. Temporary and unrecognized files are not backups. */
export function listPublishedBackups(dir: string): BackupEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of names) {
    const parsed = parseBackupName(name);
    if (!parsed) continue;
    const path = join(dir, name);
    let bytes: number;
    try {
      bytes = statSync(path).size;
    } catch {
      continue;
    }
    entries.push({ name, path, kind: parsed.kind, takenAt: parsed.takenAt, bytes });
  }
  return entries.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.name.localeCompare(a.name));
}

export interface BackupInventory {
  count: number;
  totalBytes: number;
  oldest: string | null;
  newest: string | null;
  byKind: Record<BackupKind, number>;
  /** Backups that hold the newest recoverable copy of an unfinished operation: never deleted automatically. */
  protected: string[];
  /** False when the journal could not be read, so protection could not be determined (and nothing is removed). */
  protectionKnown: boolean;
}

export function backupInventory(entries: readonly BackupEntry[], protectedNames: readonly string[] | null): BackupInventory {
  const byKind = Object.fromEntries(BACKUP_KINDS.map((k) => [k, 0])) as Record<BackupKind, number>;
  for (const e of entries) byKind[e.kind]++;
  return {
    count: entries.length,
    totalBytes: entries.reduce((n, e) => n + e.bytes, 0),
    oldest: entries.length ? entries[entries.length - 1].takenAt.toISOString() : null,
    newest: entries.length ? entries[0].takenAt.toISOString() : null,
    byKind,
    protected: protectedNames ? [...protectedNames] : [],
    protectionKnown: protectedNames !== null,
  };
}

// ─── Retention ──────────────────────────────────────────────────────────────

/**
 * The operation IDs a backup holds recoverably: the file passes quick_check
 * and every journal row its checksum. Null when the backup is not recoverable.
 */
export function recoverableOperationIds(path: string): Set<string> | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (!checkIntegrity(db, 'quick').ok) return null;
    if (verifyJournalChecksums(db).length > 0) return null;
    const rows = db.prepare('SELECT operation_id FROM operation').all() as { operation_id: string }[];
    return new Set(rows.map((r) => r.operation_id));
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * For each unfinished operation, the newest backup that holds a recoverable
 * copy of it. Those backups are protected.
 */
export function protectedBackups(
  entries: readonly BackupEntry[],
  unfinishedOperationIds: readonly string[],
  readIds: (path: string) => Set<string> | null = recoverableOperationIds,
): string[] {
  const cache = new Map<string, Set<string> | null>();
  const ids = (e: BackupEntry) => {
    if (!cache.has(e.path)) cache.set(e.path, readIds(e.path));
    return cache.get(e.path) ?? null;
  };
  const result = new Set<string>();
  for (const op of unfinishedOperationIds) {
    for (const e of entries) {
      if (ids(e)?.has(op)) {
        result.add(e.name);
        break;
      }
    }
  }
  return [...result];
}

export interface RetentionResult {
  removed: string[];
  protected: string[];
}

/**
 * Removes backups past their kind's retention, except protected ones.
 * `entries` are the published backups; `protectedNames` those that must stay.
 */
export function applyBackupRetention(
  entries: readonly BackupEntry[],
  protectedNames: readonly string[],
  now: Date,
): RetentionResult {
  const removed: string[] = [];
  const keep = new Set(protectedNames);
  for (const e of entries) {
    if (keep.has(e.name)) continue;
    const ageDays = (now.getTime() - e.takenAt.getTime()) / 86_400_000;
    if (ageDays > BACKUP_RETENTION_DAYS[e.kind]) {
      rmSync(e.path, { force: true });
      if (!existsSync(e.path)) removed.push(e.name);
    }
  }
  return { removed, protected: [...keep] };
}

/** True when no daily backup has been published on `now`'s local calendar day. */
export function dailyBackupDue(entries: readonly BackupEntry[], now: Date): boolean {
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  return !entries.some((e) => e.kind === 'daily' && day(e.takenAt) === day(now));
}

/**
 * Compacts `completed` operations older than 90 days to a summary row: their
 * steps and events are removed and their intent and base state cleared; the
 * operation row stays, re-checksummed, with `compacted_at` set. Failed,
 * unresolved and quarantined operations are never touched. The caller runs
 * it inside a transaction. Returns the compacted IDs.
 */
export function compactCompletedOperations(db: DatabaseSync, now: Date, days = COMPLETED_OPERATION_DAYS): string[] {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(`SELECT * FROM operation WHERE status = 'completed' AND compacted_at IS NULL AND updated_at < ?`)
    .all(cutoff) as unknown as OperationRow[];
  const at = now.toISOString();
  for (const op of rows) {
    db.prepare('DELETE FROM operation_event WHERE operation_id = ?').run(op.operation_id);
    db.prepare('DELETE FROM operation_step WHERE operation_id = ?').run(op.operation_id);
    writeOperationRow(db, { ...op, intent: null, base_state: null, compacted_at: at });
  }
  return rows.map((r) => r.operation_id);
}

/** Unfinished operation IDs, for protection (re-exported for the store). */
export function unfinishedOperationIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare(`SELECT operation_id FROM operation WHERE status IN (${UNFINISHED_STATUSES.map((s) => `'${s}'`).join(', ')})`)
    .all() as { operation_id: string }[];
  return rows.map((r) => r.operation_id);
}
