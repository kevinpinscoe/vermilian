// State database recovery: the code path behind the recovery dialog
// (ADR-0014 §2 and §5, VERM-175).
//
// Every choice is Kevin's and confirmed:
//   - restore a verified backup he selects explicitly, after a preview of it;
//   - salvage readable journal rows into a new database, keeping the damaged file;
//   - start a new database, only after he confirms that unresolved records
//     may be lost; the damaged file is still kept.
//
// A restore, including cross-computer disaster recovery (last resort, not a
// workspace transfer):
//   1. the backup is chosen by the user, never by its name, time or age;
//      it is copied to a private staging file and previewed from that copy:
//      source and destination installation, time, schema, workspaces and
//      unfinished operations;
//   2. it is verified (integrity_check, schema compatibility, journal tables,
//      every row checksum) before it is offered; a backup that fails is never
//      restored;
//   3. the destination's existing recoverable state is backed up and verified
//      first (a pre-recovery backup), or, when damaged, preserved, and kept;
//   4. no backup is deleted to make room;
//   5. source and destination are identified by their installation IDs;
//   6. every unfinished operation from another installation becomes
//      `quarantined`, never replayed; this installation's own unfinished
//      operations whose outcome the backup does not record become
//      `applied-unverified`, for reconciliation;
//   7. the restored workspace identities must be confirmed exactly;
//   8. credential references are resolved against this computer, and any
//      that cannot be are reported and must be acknowledged;
//   9. the timer and worklog safeguards refuse a restore while held or
//      uncertain worklogs exist;
//  10. nothing is applied until the previewed restoration is confirmed, by the
//      staged copy's SHA-256.
//
// The checks that depend on other stores (workspaces, credentials, worklogs)
// are participants, so the stores that own that data supply them.

import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { directorySyncSupported, fsyncDirectory, fsyncFile } from './stateFiles';
import {
  JOURNAL_TABLES,
  STATE_APPLICATION_ID,
  STATE_MIGRATIONS,
  STATE_SCHEMA_VERSION,
  STATE_V1_TABLES,
  UNFINISHED_STATUSES,
  createSchema,
  quarantineForeign,
  rowChecksum,
  statePaths,
  transitionOperation,
  verifyJournalChecksums,
  type JournalTable,
  type OperationRow,
  type OperationStatus,
  type StateMigration,
} from './stateDb';
import { checkIntegrity, classifyHeader, inImmediateTransaction, missingTables } from './sqliteStore';
import { listPublishedBackups, type BackupKind } from './stateBackup';

export const STATE_RESTORE_STAGING_DIRNAME = 'state-restore';

export class StateRecoveryError extends Error {
  constructor(
    readonly code:
      | 'no-preview'
      | 'not-confirmed'
      | 'verification-failed'
      | 'blocked'
      | 'destination-not-preserved'
      | 'not-damaged'
      | 'salvage-failed',
    message: string,
  ) {
    super(message);
    this.name = 'StateRecoveryError';
  }
}

// ─── Participants ───────────────────────────────────────────────────────────

export interface ParticipantContext {
  foreign: boolean;
  sourceInstallationId: string;
  destinationInstallationId: string;
}

export interface ParticipantReport {
  /** Reasons the restore must not go ahead now. */
  blockers?: string[];
  /** Information shown in the preview. */
  notes?: string[];
  /** Workspaces the backup restores; each must be confirmed. */
  workspaces?: { id: string; name: string }[];
  /** Credential references that do not resolve on this computer. */
  credentialProblems?: { reference: string; problem: string }[];
}

export interface RestoreParticipant {
  name: string;
  /** `backup` is the staged copy, read-only. */
  inspect(backup: DatabaseSync, ctx: ParticipantContext): ParticipantReport | Promise<ParticipantReport>;
}

// ─── Verification ───────────────────────────────────────────────────────────

export interface BackupFacts {
  kind: BackupKind | string;
  takenAt: string;
  /** The installation that wrote the backup. */
  sourceInstallationId: string;
  schemaVersion: number;
  operationCount: number;
}

export type BackupVerification = { ok: true; facts: BackupFacts } | { ok: false; problem: string };

/**
 * Verifies a backup file read-only: a published Vermilian state backup, of
 * this or an older schema this build can migrate, intact, with every table and
 * every journal row checksum. Never throws.
 */
export function verifyStateBackup(
  path: string,
  currentVersion = STATE_SCHEMA_VERSION,
  migrations: Readonly<Record<number, StateMigration>> = STATE_MIGRATIONS,
): BackupVerification {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const header = classifyHeader(db, STATE_APPLICATION_ID, currentVersion);
    if (header.kind === 'newer') return { ok: false, problem: `schema v${header.version} is newer than this version of Vermilian supports` };
    if (header.kind !== 'current' && header.kind !== 'older') return { ok: false, problem: 'not a Vermilian state database' };
    if (header.kind === 'older') {
      for (let v = header.version; v < currentVersion; v++) {
        if (!migrations[v]) return { ok: false, problem: `schema v${header.version} cannot be migrated by this version of Vermilian` };
      }
    }
    const integrity = checkIntegrity(db, 'full');
    if (!integrity.ok) return { ok: false, problem: `integrity_check failed: ${integrity.messages.slice(0, 3).join('; ')}` };
    const missing = missingTables(db, STATE_V1_TABLES);
    if (missing.length > 0) return { ok: false, problem: `missing ${missing.join(', ')}` };
    const failures = verifyJournalChecksums(db);
    if (failures.length > 0) return { ok: false, problem: `${failures.length} journal row(s) fail their checksum` };
    const meta = db.prepare('SELECT kind, taken_at FROM backup_meta WHERE singleton = 1').get() as
      | { kind: string; taken_at: string }
      | undefined;
    if (!meta) return { ok: false, problem: 'not a published Vermilian state backup' };
    const inst = db.prepare('SELECT installation_id FROM installation WHERE singleton = 1').get() as
      | { installation_id: string }
      | undefined;
    if (!inst) return { ok: false, problem: 'it records no installation' };
    const ops = db.prepare('SELECT count(*) AS n FROM operation').get() as { n: number };
    return {
      ok: true,
      facts: {
        kind: meta.kind,
        takenAt: meta.taken_at,
        sourceInstallationId: inst.installation_id,
        schemaVersion: header.version,
        operationCount: Number(ops.n),
      },
    };
  } catch (err) {
    return { ok: false, problem: (err as Error).message };
  } finally {
    db?.close();
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ─── Recovery service ───────────────────────────────────────────────────────

export type LiveState = 'ready' | 'damaged' | 'unavailable' | 'missing';

export interface RecoveryHooks {
  /** The live database's state as the store sees it now. */
  liveState(): LiveState;
  /** Publishes and verifies a pre-recovery backup of the ready live database; returns its path. */
  preRecoveryBackup(): Promise<string>;
  /** Preserves an existing, unusable live file in `state-damaged/` (idempotent); returns the directory. */
  preserveLive(): string;
  /** Closes the live connection, if any, before its file is replaced. */
  closeLive(): void;
  /** Reopens the store on the new live file. */
  reopen(): void;
}

export interface RecoveryOptions {
  dataDir: string;
  /** This computer's installation ID (from the installation file). */
  installationId: string;
  participants?: RestoreParticipant[];
  hooks: RecoveryHooks;
  now?: () => Date;
  platform?: NodeJS.Platform;
  currentVersion?: number;
  migrations?: Readonly<Record<number, StateMigration>>;
}

export interface BackupCandidate {
  path: string;
  name: string;
  verification: BackupVerification;
}

export interface PreviewOperation {
  id: string;
  kind: string;
  owner: string;
  workspaceId: string | null;
  status: OperationStatus;
  /** What a restore makes of it, or null when it stays as it is. */
  becomes: OperationStatus | null;
}

export interface RestorePreview {
  token: string;
  backup: BackupFacts & { path: string; sha256: string; bytes: number };
  destinationInstallationId: string;
  /** True when the backup was written by another installation (cross-computer disaster recovery). */
  foreign: boolean;
  liveState: LiveState;
  unfinishedOperations: PreviewOperation[];
  workspaces: { id: string; name: string }[];
  credentialProblems: { reference: string; problem: string }[];
  blockers: string[];
  notes: string[];
}

export interface RestoreConfirmation {
  /** The previewed staged copy's SHA-256: confirms exactly the backup that was shown. */
  sha256: string;
  /** Exactly the workspace IDs the preview listed. */
  workspaceIds: string[];
  /** Required when the preview reported credential problems. */
  acknowledgeCredentialProblems?: boolean;
  /** Required when the preview lists operations that become quarantined. */
  acknowledgeQuarantine?: boolean;
}

export interface RestoreResult {
  restoredFrom: string;
  /** The destination's own state, kept before it was replaced: a pre-recovery backup or a preserved damaged copy. */
  destinationKept: { kind: 'pre-recovery-backup' | 'preserved' | 'none'; path: string | null };
  quarantined: string[];
  markedAppliedUnverified: string[];
}

export interface SalvageResult {
  preservedDir: string;
  salvaged: Record<JournalTable, number>;
  rejected: Record<JournalTable, number>;
  markedAppliedUnverified: string[];
  quarantined: string[];
}

interface Pending {
  preview: RestorePreview;
  staged: string;
}

export class StateRecovery {
  private pending: Pending | null = null;
  private readonly now: () => Date;
  private readonly paths: ReturnType<typeof statePaths>;
  private readonly staging: string;

  constructor(private readonly opts: RecoveryOptions) {
    this.now = opts.now ?? (() => new Date());
    this.paths = statePaths(opts.dataDir);
    this.staging = join(opts.dataDir, STATE_RESTORE_STAGING_DIRNAME);
  }

  /** The published backups in `state-backups/`, newest first, each verified. Nothing is chosen. */
  candidates(): BackupCandidate[] {
    return listPublishedBackups(this.paths.backups).map((e) => ({
      path: e.path,
      name: e.name,
      verification: verifyStateBackup(e.path, this.opts.currentVersion, this.opts.migrations),
    }));
  }

  /**
   * Stages and previews the backup at `path`, which the user selected
   * explicitly (from the candidates or, for disaster recovery, anywhere).
   * Throws when it fails verification: such a backup is never offered.
   */
  async preview(path: string): Promise<RestorePreview> {
    this.discardPending();
    mkdirSync(this.staging, { recursive: true });
    const token = randomUUID();
    const staged = join(this.staging, `${token}.sqlite`);
    copyFileSync(path, staged, fsConstants.COPYFILE_EXCL);
    try {
      const preview = await this.buildPreview(token, path, staged);
      this.pending = { preview, staged };
      return preview;
    } catch (err) {
      rmSync(staged, { force: true });
      throw err;
    }
  }

  /** Discards the pending preview, if any. */
  cancel(): void {
    this.discardPending();
  }

  private discardPending(): void {
    if (this.pending) rmSync(this.pending.staged, { force: true });
    this.pending = null;
  }

  private async buildPreview(token: string, original: string, staged: string): Promise<RestorePreview> {
    const verification = verifyStateBackup(staged, this.opts.currentVersion, this.opts.migrations);
    if (!verification.ok) {
      throw new StateRecoveryError('verification-failed', `The backup failed verification and cannot be restored: ${verification.problem}`);
    }
    const facts = verification.facts;
    const foreign = facts.sourceInstallationId !== this.opts.installationId;
    const db = new DatabaseSync(staged, { readOnly: true });
    try {
      const ops = db
        .prepare(`SELECT * FROM operation WHERE status IN (${UNFINISHED_STATUSES.map((s) => `'${s}'`).join(', ')}) ORDER BY created_at`)
        .all() as unknown as OperationRow[];
      const unfinishedOperations = ops.map((op) => ({
        id: op.operation_id,
        kind: op.kind,
        owner: op.owner,
        workspaceId: op.workspace_id,
        status: op.status,
        becomes: restoredStatus(op, this.opts.installationId),
      }));
      const ctx: ParticipantContext = {
        foreign,
        sourceInstallationId: facts.sourceInstallationId,
        destinationInstallationId: this.opts.installationId,
      };
      const reports = await Promise.all((this.opts.participants ?? []).map((p) => p.inspect(db, ctx)));
      const blockers = reports.flatMap((r) => r.blockers ?? []);
      const liveState = this.opts.hooks.liveState();
      return {
        token,
        backup: { ...facts, path: original, sha256: sha256File(staged), bytes: statSync(staged).size },
        destinationInstallationId: this.opts.installationId,
        foreign,
        liveState,
        unfinishedOperations,
        workspaces: reports.flatMap((r) => r.workspaces ?? []),
        credentialProblems: reports.flatMap((r) => r.credentialProblems ?? []),
        blockers,
        notes: reports.flatMap((r) => r.notes ?? []),
      };
    } finally {
      db.close();
    }
  }

  /** Applies the pending preview, once its restoration is confirmed exactly as previewed. */
  async apply(token: string, confirmation: RestoreConfirmation): Promise<RestoreResult> {
    const pending = this.pending;
    if (!pending || pending.preview.token !== token) {
      throw new StateRecoveryError('no-preview', 'There is no previewed restore to confirm; preview the backup again');
    }
    const p = pending.preview;
    const wanted = [...p.workspaces.map((w) => w.id)].sort().join('\n');
    const given = [...(confirmation.workspaceIds ?? [])].sort().join('\n');
    if (confirmation.sha256 !== p.backup.sha256) throw new StateRecoveryError('not-confirmed', 'The confirmation is not for the previewed backup');
    if (given !== wanted) throw new StateRecoveryError('not-confirmed', 'The restored workspace identities were not confirmed exactly');
    if (p.credentialProblems.length > 0 && !confirmation.acknowledgeCredentialProblems) {
      throw new StateRecoveryError('not-confirmed', 'The unresolved credential references were not acknowledged');
    }
    if (p.unfinishedOperations.some((o) => o.becomes === 'quarantined') && !confirmation.acknowledgeQuarantine) {
      throw new StateRecoveryError('not-confirmed', 'The quarantine of another installation\'s operations was not acknowledged');
    }

    // The staged copy must still be what was previewed, and the safeguards must still pass now.
    if (sha256File(pending.staged) !== p.backup.sha256) {
      this.discardPending();
      throw new StateRecoveryError('verification-failed', 'The staged backup changed after it was previewed; preview it again');
    }
    const fresh = await this.buildPreview(p.token, p.backup.path, pending.staged);
    if (fresh.blockers.length > 0) {
      throw new StateRecoveryError('blocked', `The restore cannot go ahead: ${fresh.blockers.join('; ')}`);
    }

    const destinationKept = await this.keepDestination();

    // Build the restored file beside the live one, then put it in place.
    const tmp = `${this.paths.db}.restore-${randomUUID()}.tmp`;
    copyFileSync(pending.staged, tmp, fsConstants.COPYFILE_EXCL);
    let quarantined: string[];
    let markedAppliedUnverified: string[] = [];
    try {
      const db = new DatabaseSync(tmp);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
        inImmediateTransaction(db, () => {
          db.exec('DELETE FROM backup_meta');
          markedAppliedUnverified = markOwnUnfinished(db, this.opts.installationId, this.now(), `restored from backup ${p.backup.sha256.slice(0, 12)}; outcome not recorded`);
        });
        quarantined = quarantineForeign(db, this.opts.installationId, this.now)?.quarantined ?? [];
        const integrity = checkIntegrity(db, 'full');
        if (!integrity.ok || verifyJournalChecksums(db).length > 0) throw new Error('the restored database failed verification');
      } finally {
        db.close();
      }
      this.install(tmp);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    this.discardPending();
    this.opts.hooks.reopen();
    return { restoredFrom: p.backup.path, destinationKept, quarantined, markedAppliedUnverified };
  }

  /**
   * Salvages readable journal rows from the damaged live database into a new
   * one: rows that read back with a valid checksum are kept, every other row
   * is counted as rejected. Diagnostic data is not salvaged (it is rebuilt).
   * The damaged file is preserved first and kept.
   */
  async salvage(confirmation: { confirmed: boolean }): Promise<SalvageResult> {
    if (!confirmation.confirmed) throw new StateRecoveryError('not-confirmed', 'Salvaging was not confirmed');
    const state = this.opts.hooks.liveState();
    if (state !== 'damaged') throw new StateRecoveryError('not-damaged', 'Salvage applies only to a damaged state database');
    const preservedDir = this.opts.hooks.preserveLive();
    this.opts.hooks.closeLive();

    const salvaged = Object.fromEntries(JOURNAL_TABLES.map((t) => [t, 0])) as Record<JournalTable, number>;
    const rejected = Object.fromEntries(JOURNAL_TABLES.map((t) => [t, 0])) as Record<JournalTable, number>;
    const tmp = `${this.paths.db}.salvage-${randomUUID()}.tmp`;
    let markedAppliedUnverified: string[] = [];
    let quarantined: string[];
    let source: DatabaseSync;
    try {
      source = new DatabaseSync(join(preservedDir, basename(this.paths.db)), { readOnly: true });
    } catch (err) {
      throw new StateRecoveryError('salvage-failed', `The damaged database cannot be opened at all: ${(err as Error).message}`);
    }
    try {
      const target = new DatabaseSync(tmp);
      try {
        target.exec('PRAGMA journal_mode = DELETE');
        inImmediateTransaction(target, () => {
          createSchema(target, this.opts.installationId, this.now(), this.opts.migrations, this.opts.currentVersion);
          const operations = new Set<string>();
          for (const table of JOURNAL_TABLES) {
            for (const row of readableRows(source, table, () => rejected[table]++)) {
              const owned = table === 'operation' || table === 'workspace_lock' || operations.has(String(row.operation_id));
              if (row.checksum !== rowChecksum(table, row) || !owned) {
                rejected[table]++;
                continue;
              }
              insertRow(target, table, row);
              if (table === 'operation') operations.add(String(row.operation_id));
              salvaged[table]++;
            }
          }
          markedAppliedUnverified = markOwnUnfinished(target, this.opts.installationId, this.now(), 'salvaged from a damaged database; outcome not recorded');
        });
      } finally {
        target.close();
      }
      // Operations another installation wrote are quarantined, as on any restore.
      const check = new DatabaseSync(tmp);
      try {
        quarantined = quarantineForeignOperations(check, this.opts.installationId, this.now());
        if (!checkIntegrity(check, 'full').ok || verifyJournalChecksums(check).length > 0) {
          throw new Error('the salvaged database failed verification');
        }
      } finally {
        check.close();
      }
      this.install(tmp);
    } catch (err) {
      rmSync(tmp, { force: true });
      if (err instanceof StateRecoveryError) throw err;
      throw new StateRecoveryError('salvage-failed', `Salvage failed; the damaged database is unchanged: ${(err as Error).message}`);
    } finally {
      source.close();
    }
    this.opts.hooks.reopen();
    return { preservedDir, salvaged, rejected, markedAppliedUnverified, quarantined };
  }

  /**
   * Starts a new, empty state database, only after the user has confirmed that
   * unresolved records may be lost. An existing file is preserved first and
   * kept; a ready database is never replaced this way.
   */
  startNew(confirmation: { acceptLossOfUnresolvedRecords: boolean }): { preservedDir: string | null } {
    if (!confirmation.acceptLossOfUnresolvedRecords) {
      throw new StateRecoveryError('not-confirmed', 'Starting a new state database needs confirmation that unresolved records may be lost');
    }
    const state = this.opts.hooks.liveState();
    if (state === 'ready') throw new StateRecoveryError('not-damaged', 'The state database is usable; it is not replaced');
    const preservedDir = existsSync(this.paths.db) ? this.opts.hooks.preserveLive() : null;
    if (preservedDir && !existsSync(join(preservedDir, basename(this.paths.db)))) {
      throw new StateRecoveryError('destination-not-preserved', 'The damaged database was not preserved, so it is left in place');
    }
    this.opts.hooks.closeLive();
    const tmp = `${this.paths.db}.new-${randomUUID()}.tmp`;
    try {
      const db = new DatabaseSync(tmp);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
        inImmediateTransaction(db, () => createSchema(db, this.opts.installationId, this.now(), this.opts.migrations, this.opts.currentVersion));
      } finally {
        db.close();
      }
      this.install(tmp);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    this.opts.hooks.reopen();
    return { preservedDir };
  }

  // Keeps the destination's existing state before anything replaces it.
  private async keepDestination(): Promise<RestoreResult['destinationKept']> {
    const state = this.opts.hooks.liveState();
    try {
      if (state === 'ready') return { kind: 'pre-recovery-backup', path: await this.opts.hooks.preRecoveryBackup() };
      if (existsSync(this.paths.db)) return { kind: 'preserved', path: this.opts.hooks.preserveLive() };
      return { kind: 'none', path: null };
    } catch (err) {
      throw new StateRecoveryError(
        'destination-not-preserved',
        `This computer's existing state could not be backed up first, so nothing was restored: ${(err as Error).message}`,
      );
    }
  }

  // Puts a finished, verified database file in place of the live one: flushed,
  // the old side files removed (a stale -wal must never be applied to the new
  // file), renamed over the live name, and the directory flushed.
  private install(tmp: string): void {
    fsyncFile(tmp);
    this.opts.hooks.closeLive();
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(this.paths.db + suffix, { force: true });
    renameSync(tmp, this.paths.db);
    if (directorySyncSupported(this.opts.platform)) {
      try {
        fsyncDirectory(this.opts.dataDir);
      } catch {
        /* in place; the directory flush is best effort on this platform */
      }
    }
  }
}

// What a restore makes of an unfinished operation: another installation's
// become quarantined; this installation's pending or applying ones become
// applied-unverified (their outcome after the backup is not recorded).
function restoredStatus(op: OperationRow, installationId: string): OperationStatus | null {
  if (op.installation_id !== installationId) return 'quarantined';
  if (op.status === 'pending' || op.status === 'applying') return 'applied-unverified';
  return null;
}

function markOwnUnfinished(db: DatabaseSync, installationId: string, now: Date, note: string): string[] {
  const rows = db
    .prepare(`SELECT operation_id FROM operation WHERE installation_id = ? AND status IN ('pending', 'applying')`)
    .all(installationId) as { operation_id: string }[];
  for (const r of rows) transitionOperation(db, r.operation_id, 'applied-unverified', now.toISOString(), note);
  return rows.map((r) => r.operation_id);
}

function quarantineForeignOperations(db: DatabaseSync, installationId: string, now: Date): string[] {
  const rows = db
    .prepare(`SELECT operation_id FROM operation WHERE installation_id != ? AND status IN (${UNFINISHED_STATUSES.map((s) => `'${s}'`).join(', ')})`)
    .all(installationId) as { operation_id: string }[];
  inImmediateTransaction(db, () => {
    for (const r of rows) {
      transitionOperation(db, r.operation_id, 'quarantined', now.toISOString(), 'salvaged from another installation; never replayed');
    }
  });
  return rows.map((r) => r.operation_id);
}

type Row = Record<string, unknown>;

// Reads every row of `table` that SQLite can still return. When the table
// cannot be scanned in one pass, rows are read one rowid at a time and each
// unreadable one is reported through `onUnreadable`.
function* readableRows(db: DatabaseSync, table: JournalTable, onUnreadable: () => void): Generator<Row> {
  let rows: Row[] | null;
  try {
    rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Row[];
  } catch {
    rows = null;
  }
  if (rows) {
    yield* rows;
    return;
  }
  let maxRowid: number;
  try {
    maxRowid = Number((db.prepare(`SELECT max(rowid) AS m FROM ${table}`).get() as { m: number | null }).m ?? 0);
  } catch {
    onUnreadable();
    return;
  }
  const one = db.prepare(`SELECT * FROM ${table} WHERE rowid = ?`);
  for (let rowid = 1; rowid <= Math.min(maxRowid, 1_000_000); rowid++) {
    try {
      const row = one.get(rowid) as Row | undefined;
      if (row) yield row;
    } catch {
      onUnreadable();
    }
  }
}

function insertRow(db: DatabaseSync, table: JournalTable, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...columns.map((c) => row[c] as string | number | null),
  );
}
