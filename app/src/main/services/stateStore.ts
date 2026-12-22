// The state database at run time (VERM-175): one store per process, opened
// once at start-up by the process that owns the data directory (VERM-174).
//
//   - status() says whether the database is ready, damaged (preserved, fail
//     closed) or unavailable (refused untouched);
//   - requireJournal() is the gate every journal-dependent operation passes
//     (membership changes, coordinated imports, consequential configuration
//     writes, repairs): it refuses, with a clear message, while the journal's
//     integrity cannot be established;
//   - runwayEdit() decides whether an ordinary local Runway edit may go ahead
//     (ADR-0014 §5: only when the workspace is independently known not to be
//     locked);
//   - every write to the database, backups included, runs through one queue,
//     so a backup's row counts are those of the moment it copied;
//   - maintenance() takes the daily backup, applies backup retention and
//     compacts old completed operations, after start-up, never blocking it.
//
// No Electron import: the caller passes the data directory.

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  StateBackupError,
  applyBackupRetention,
  backupInventory,
  backupProtection,
  compactCompletedOperations,
  dailyBackupDue,
  expiredBackups,
  listPublishedBackups,
  liveOperationStatuses,
  publishStateBackup,
  publishStateCopySync,
  removeAbandonedTemps,
  type BackupInventory,
  type BackupProtection,
  type BackupKind,
  type PublicationStep,
  type PublishedBackup,
} from './stateBackup';
import {
  JournalDamageError,
  UNFINISHED_STATUSES,
  openStateDb,
  preserveOnce,
  rowChecksum,
  statePaths,
  workspaceLockState,
  type OperationStatus,
  type RunwayEditDecision,
  type StateMigration,
  type StateOpenResult,
  type WorkspaceLockState,
  verifyJournalChecksums,
} from './stateDb';

const STATE_UNREADABLE = 'The state database cannot be read reliably, so whether this workspace is locked cannot be established.';

/** Unfinished operations as the journal can establish them; `unknown` never means "none". */
export type UnfinishedState =
  | {
      state: 'known';
      operations: { operationId: string; kind: string; owner: string; workspaceId: string | null; status: OperationStatus }[];
    }
  | { state: 'unknown'; reason: string };
import { checkIntegrity, inImmediateTransaction, isCorruptionError } from './sqliteStore';
import { StateRecovery, type DestinationState, type LiveState, type RestoreParticipant } from './stateRecovery';

export type StateStatus =
  | {
      state: 'ready';
      installationId: string;
      created: boolean;
      foreignInstallation?: { source: string; quarantined: string[]; recoveredWorkspaces?: string[] };
      migratedFrom?: { version: number; backupPath: string };
      lastBackup?: { name: string; kind: BackupKind; takenAt: string };
      /** The most recent backup or maintenance failure, for the local checks (VERM-178). */
      lastFailure?: string;
    }
  | { state: 'damaged'; cause: string; detail: string; preservedDir: string; installationId: string | null }
  | { state: 'unavailable'; cause: string; detail: string; installationId: string | null };

export class JournalUnavailableError extends Error {
  readonly code = 'journal-unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'JournalUnavailableError';
  }
}

/** A local Runway edit refused by the fail-closed rule (ADR-0014 §5). */
export class RunwayEditRefusedError extends Error {
  readonly code = 'state-unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'RunwayEditRefusedError';
  }
}

export interface StateStoreOptions {
  dataDir: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  participants?: RestoreParticipant[];
  /** Participants a restore cannot be verified without (see StateRecovery). */
  requiredParticipants?: string[];
  /** Fault injection for backup publication (tests and the isolated e2e build only). */
  backupFaults?: Partial<Record<PublicationStep, () => void>>;
  migrations?: Readonly<Record<number, StateMigration>>;
  currentVersion?: number;
  /** This build's DATA_BUILD (tests only; default the shared constant). */
  dataBuild?: number;
  /**
   * The application write gate (VERM-247). Recovery takes it exclusively
   * before it enters this store's queue: gate first, queue second, never the
   * reverse. Without one (unit tests of the store alone) recovery takes the
   * queue only.
   */
  writeGate?: RecoveryWriteGate;
}

/** What the store needs of the application write gate. */
export interface RecoveryWriteGate {
  exclusive<T>(operation: () => T | Promise<T>): Promise<T>;
  /** Whether the caller is inside the gate's active turn. */
  inside(): boolean;
}

/** A recovery requested where it would have to nest inside a write; refused, nothing changed. */
export class RecoveryNestingError extends Error {
  readonly code = 'recovery-nested';
  constructor(where: string) {
    super(`A state database recovery cannot start from inside ${where}; it runs on its own. Nothing was changed.`);
    this.name = 'RecoveryNestingError';
  }
}

export interface MaintenanceReport {
  daily: PublishedBackup | null;
  removedBackups: string[];
  /** Backups past retention kept because each is a recovery point of an operation whose records must be preserved. */
  protectedBackups: string[];
  /** Backups past retention kept because they could not be verified. */
  unverifiableBackups: string[];
  compactedOperations: string[];
  abandonedTemps: string[];
  /** Why no backup was removed and nothing compacted, when retention was suspended; null when it ran. */
  retentionSuspended: string | null;
}

export class StateStore {
  private opened: StateOpenResult | null = null;
  private lastBackup: { name: string; kind: BackupKind; takenAt: string } | undefined;
  private lastFailure: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private recovering = false;
  // Marks work running in the queue, to refuse a recovery that would nest in it.
  private readonly queueSlot = new AsyncLocalStorage<{ active: boolean }>();
  // The gate a whole-data restore holds while it runs recovery steps (withHeldGate).
  private readonly heldGate = new AsyncLocalStorage<RecoveryWriteGate>();
  // While a whole-data restore holds the queue: settles when it lets go.
  private othersHeld: Promise<void> | null = null;
  private readonly now: () => Date;
  private readonly paths: ReturnType<typeof statePaths>;
  readonly recovery: StateRecovery;

  constructor(private readonly opts: StateStoreOptions) {
    this.now = opts.now ?? (() => new Date());
    this.paths = statePaths(opts.dataDir);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const store = this;
    this.recovery = new StateRecovery({
      dataDir: opts.dataDir,
      // Read when a recovery runs, after open() has read the installation file.
      get installationId() {
        const id = store.opened?.installationId;
        if (!id) throw new Error('This installation has no readable installation ID');
        return id;
      },
      participants: opts.participants,
      requiredParticipants: opts.requiredParticipants,
      now: this.now,
      platform: opts.platform,
      migrations: opts.migrations,
      currentVersion: opts.currentVersion,
      dataBuild: opts.dataBuild,
      hooks: {
        liveState: () => this.liveState(),
        destination: () => this.destination(),
        // The store's one queue: recovery excludes every other write, backup,
        // maintenance step and recovery request, and is never nested.
        // Gate first (VERM-247): no application write overlaps the
        // replacement, reopening or verification. A request from inside the
        // queue or a gate turn would wait on itself, so it is refused —
        // except from a caller that took the gate for a whole-data restore
        // and said so through withHeldGate (VERM-272): that caller already
        // holds the gate, so the recovery enters only the store's queue.
        exclusive: (work) => {
          if (this.inQueue()) return Promise.reject(new RecoveryNestingError('a state database write'));
          const gate = this.opts.writeGate;
          if (gate?.inside() && this.heldGate.getStore() !== gate) return Promise.reject(new RecoveryNestingError('an application write'));
          const queued = () =>
            this.run(async () => {
              this.recovering = true;
              try {
                return await work();
              } finally {
                this.recovering = false;
              }
            });
          // Holding the gate already (withHeldGate): never acquired a second time.
          return gate && !gate.inside() ? gate.exclusive(queued) : queued();
        },
        preRecoveryBackup: async () => (await this.publishBackup('pre-recovery')).path,
        preserveLive: () => this.preserveLive(),
        closeLive: () => this.closeLive(),
        reopen: () => {
          this.open();
        },
      },
    });
  }

  /** Opens (or reopens) the database. Never throws for a damaged or refused file; see status(). */
  open(): StateStatus {
    this.closeLive();
    this.opened = openStateDb(this.opts.dataDir, {
      now: this.now,
      migrations: this.opts.migrations,
      currentVersion: this.opts.currentVersion,
      dataBuild: this.opts.dataBuild,
      platform: this.opts.platform,
      preMigrationBackup: (db) =>
        publishStateCopySync(db, {
          dir: this.paths.backups,
          kind: 'pre-migration',
          installationId: this.installationIdForBackup(db),
          now: this.now,
          platform: this.opts.platform,
          faults: this.opts.backupFaults,
        }).path,
    });
    return this.status();
  }

  status(): StateStatus {
    const o = this.opened;
    if (!o) return { state: 'unavailable', cause: 'not-opened', detail: 'The state database has not been opened', installationId: null };
    switch (o.kind) {
      case 'ready': {
        const s: StateStatus = { state: 'ready', installationId: o.installationId, created: o.created };
        if (o.foreignInstallation) s.foreignInstallation = o.foreignInstallation;
        if (o.migratedFrom) s.migratedFrom = o.migratedFrom;
        if (this.lastBackup) s.lastBackup = this.lastBackup;
        if (this.lastFailure) s.lastFailure = this.lastFailure;
        return s;
      }
      case 'damaged':
        return { state: 'damaged', cause: o.cause, detail: o.detail, preservedDir: o.preservedDir, installationId: o.installationId };
      case 'unavailable':
        return { state: 'unavailable', cause: o.cause, detail: o.detail, installationId: o.installationId };
    }
  }

  /**
   * Runs `work`, whose caller already holds the application write gate in
   * its active turn for a whole-data restore (Restore…, VERM-272: one turn
   * for the complete apply and any put-back). Recovery requests made by
   * `work` (preview, apply, cancel) then enter the store's queue directly
   * instead of taking the gate again, so the order stays gate first, then
   * the store's queue, and nothing is acquired twice. Refused, running
   * nothing, unless the caller is inside the gate's active turn and outside
   * the store's queue.
   */
  withHeldGate<T>(work: () => Promise<T>): Promise<T> {
    const gate = this.opts.writeGate;
    if (!gate?.inside()) return Promise.reject(new Error('A restore must hold the application write gate to run recovery steps. Nothing was changed.'));
    if (this.inQueue()) return Promise.reject(new RecoveryNestingError('a state database write'));
    return this.heldGate.run(gate, work);
  }

  /**
   * Holds the queue for a whole-data restore (VERM-272): work not asked for
   * through withHeldGate waits until the returned function is called, and
   * never runs when the app exits first. Not every state database write takes
   * the application write gate (the journal, workspaces, maintenance), so
   * holding the gate alone would let one change the restored database.
   */
  holdOthers(): () => void {
    if (!this.opts.writeGate?.inside()) throw new Error('A restore must hold the application write gate to hold the state database.');
    if (this.othersHeld) throw new Error('The state database is already held by a restore.');
    let letGo!: () => void;
    this.othersHeld = new Promise<void>((r) => (letGo = r));
    return () => {
      this.othersHeld = null;
      letGo();
    };
  }

  private inQueue(): boolean {
    return this.queueSlot.getStore()?.active === true;
  }

  /**
   * Runs `work` after every write queued before it, one at a time. Journal
   * damage discovered by the work turns the store damaged (fail closed): a
   * clean start-up check never outweighs later evidence.
   */
  run<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.othersHeld && !this.heldGate.getStore()) return this.othersHeld.then(() => this.run(work));
    const next = this.queue
      .then(() => {
        const slot = { active: true };
        return this.queueSlot.run(slot, async () => {
          try {
            return await work();
          } finally {
            slot.active = false;
          }
        });
      })
      .catch((err: unknown) => {
        this.noteDamage(err);
        throw err;
      });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * The journal connection, for an operation that needs the journal. Refuses
   * (fail closed) while the database or the journal cannot be trusted, or a
   * recovery is replacing it.
   */
  requireJournal(purpose: string): DatabaseSync {
    const o = this.opened;
    if (o?.kind === 'ready' && !this.recovering) return o.db;
    const why = this.recovering
      ? 'a recovery of the state database is in progress'
      : o?.kind === 'damaged'
        ? 'the state database is damaged and has been preserved; recover it in Settings first'
        : o?.kind === 'unavailable'
          ? `the state database is unavailable (${o.detail})`
          : 'the state database is not open';
    throw new JournalUnavailableError(`${purpose} cannot start: ${why}. Nothing was changed.`);
  }

  /**
   * Records journal damage found after start-up: the database is preserved,
   * left in place, and the store fails closed from now on.
   */
  reportJournalDamage(detail: string, cause: 'journal-checksums' | 'integrity' = 'journal-checksums'): void {
    const o = this.opened;
    if (o?.kind !== 'ready') return;
    this.closeLive();
    let preservedDir = '';
    try {
      preservedDir = preserveOnce(this.paths.db, this.paths.damaged, this.now());
    } catch (err) {
      detail = `${detail}; it could not be preserved: ${(err as Error).message}`;
    }
    this.opened = { kind: 'damaged', cause, detail, preservedDir, installationId: o.installationId };
  }

  private noteDamage(err: unknown): void {
    if (err instanceof StateBackupError && err.liveJournalDamage) this.reportJournalDamage(err.liveJournalDamage.message, 'journal-checksums');
    else if (err instanceof JournalDamageError) this.reportJournalDamage(err.message, 'journal-checksums');
    else if (!(err instanceof StateBackupError) && isCorruptionError(err)) this.reportJournalDamage((err as Error).message, 'integrity');
  }

  /** Whether an ordinary local Runway edit of `workspaceId` (every workspace when undefined) may go ahead. */
  runwayEdit(workspaceId?: string): RunwayEditDecision {
    const s = this.lockState(workspaceId);
    if (s.state === 'unlocked') return { ok: true };
    if (s.state === 'unknown' && s.reason === STATE_UNREADABLE) {
      return {
        ok: false,
        reason:
          'The state database cannot be read reliably, so whether this workspace is locked by an unfinished operation cannot be established. Local Runway edits are refused until it is recovered.',
      };
    }
    return { ok: false, reason: s.reason };
  }

  /**
   * The lock state of `workspaceId` (any workspace when undefined), for
   * callers that must decide whether they can interfere with an unfinished
   * coordinated operation (VERM-176). `unknown` whenever it cannot be
   * established, never `unlocked`; callers treat `unknown` as locked.
   */
  lockState(workspaceId?: string): WorkspaceLockState {
    if (this.recovering) {
      return { state: 'unknown', reason: 'A recovery of the state database is in progress, so whether this workspace is locked cannot be established.' };
    }
    return this.withLockDb((db) => workspaceLockState(db, workspaceId)) ?? { state: 'unknown', reason: STATE_UNREADABLE };
  }

  /**
   * Every unfinished operation, each row verified, or `unknown` when the
   * journal cannot be read or any operation record fails its checksum (it may
   * be unfinished). Read-only; reads a damaged journal's file independently
   * when the file itself passes quick_check.
   */
  unfinishedState(): UnfinishedState {
    if (this.recovering) return { state: 'unknown', reason: 'A recovery of the state database is in progress.' };
    return (
      this.withLockDb((db): UnfinishedState => {
        let rows: Record<string, unknown>[];
        try {
          rows = db.prepare('SELECT * FROM operation').all() as Record<string, unknown>[];
        } catch {
          return { state: 'unknown', reason: 'The operation records cannot be read.' };
        }
        if (rows.some((r) => r.checksum !== rowChecksum('operation', r))) {
          return { state: 'unknown', reason: 'An operation record is damaged, so unfinished operations cannot be ruled out.' };
        }
        const operations = rows
          .filter((r) => (UNFINISHED_STATUSES as readonly unknown[]).includes(r.status))
          .map((r) => ({
            operationId: String(r.operation_id),
            kind: String(r.kind),
            owner: String(r.owner),
            workspaceId: r.workspace_id === null ? null : String(r.workspace_id),
            status: r.status as OperationStatus,
          }))
          .sort((a, b) => a.operationId.localeCompare(b.operationId));
        return { state: 'known', operations };
      }) ?? { state: 'unknown', reason: STATE_UNREADABLE }
    );
  }

  /**
   * Runs `read` against the live connection, or, when only journal records
   * failed (the file passed its header and quick_check), against an
   * independent read-only connection. Undefined when neither is possible.
   */
  private withLockDb<T>(read: (db: DatabaseSync) => T): T | undefined {
    const o = this.opened;
    if (o?.kind === 'ready') return read(o.db);
    if (o?.kind === 'damaged' && (o.cause === 'journal-checksums' || o.cause === 'journal-tables')) {
      let ro: DatabaseSync | null = null;
      try {
        ro = new DatabaseSync(this.paths.db, { readOnly: true });
        if (checkIntegrity(ro, 'quick').ok) return read(ro);
      } catch {
        /* undefined: cannot be established */
      } finally {
        ro?.close();
      }
    }
    return undefined;
  }

  /** This installation's ID, when it could be read. */
  get installationId(): string | null {
    return this.opened?.installationId ?? null;
  }

  /** The store's clock. */
  clock(): Date {
    return this.now();
  }

  /** Writes and durably publishes a backup now, through the write queue. */
  backupNow(kind: BackupKind, operationId?: string): Promise<PublishedBackup> {
    return this.run(() => this.publishBackup(kind, operationId));
  }

  // Unqueued: the caller holds the queue (backupNow, or a recovery's pre-recovery backup).
  private async publishBackup(kind: BackupKind, operationId?: string): Promise<PublishedBackup> {
    const o = this.opened;
    if (o?.kind !== 'ready') throw new JournalUnavailableError('The backup cannot start: the state database is not ready. Nothing was changed.');
    try {
      const published = await publishStateBackup(o.db, {
        dir: this.paths.backups,
        kind,
        installationId: this.installationIdForBackup(o.db),
        now: this.now,
        operationId,
        platform: this.opts.platform,
        faults: this.opts.backupFaults,
      });
      this.lastBackup = { name: published.name, kind, takenAt: published.takenAt };
      return published;
    } catch (err) {
      this.lastFailure = `${this.now().toISOString()} ${kind} backup: ${(err as Error).message}`;
      throw err;
    }
  }

  /**
   * Daily backup (first start of the local day), backup retention and
   * journal compaction. Only on a ready database: while the journal cannot be
   * read, no backup is removed, because protection cannot be determined.
   */
  async maintenance(): Promise<MaintenanceReport> {
    const report: MaintenanceReport = {
      daily: null,
      removedBackups: [],
      protectedBackups: [],
      unverifiableBackups: [],
      compactedOperations: [],
      abandonedTemps: [],
      retentionSuspended: null,
    };
    if (this.opened?.kind !== 'ready') return { ...report, retentionSuspended: 'the state database is not ready' };
    report.abandonedTemps = await this.run(() => removeAbandonedTemps(this.paths.backups));
    try {
      report.daily = await this.run(() =>
        this.opened?.kind === 'ready' && dailyBackupDue(listPublishedBackups(this.paths.backups), this.now()) ? this.publishBackup('daily') : null,
      );
    } catch {
      /* recorded in lastFailure; retention still must not remove anything it cannot classify */
    }
    await this.run(() => {
      // Re-checked inside the queue: a recovery or later damage may have intervened.
      const o = this.opened;
      if (o?.kind !== 'ready') {
        report.retentionSuspended = 'the state database is not ready';
        return;
      }
      // Retention reads operation statuses from the live journal, so the journal
      // is verified first: a startup check is no evidence about it now. Damage
      // suspends every removal and turns the store damaged (fail closed).
      const integrity = checkIntegrity(o.db, 'quick');
      const failures = integrity.ok ? verifyJournalChecksums(o.db) : [];
      if (!integrity.ok || failures.length > 0) {
        const detail = !integrity.ok
          ? `the state database failed its integrity check before backup retention: ${integrity.messages.join('; ')}`
          : `${failures.length} journal row(s) failed their checksum before backup retention`;
        report.retentionSuspended = `${detail}; no backup was removed`;
        this.reportJournalDamage(detail, integrity.ok ? 'journal-checksums' : 'integrity');
        return;
      }
      const entries = listPublishedBackups(this.paths.backups);
      const expired = expiredBackups(entries, this.now());
      const protection = backupProtection(entries, liveOperationStatuses(o.db), expired);
      report.protectedBackups = protection.protected;
      report.unverifiableBackups = protection.unverifiable;
      report.removedBackups = applyBackupRetention(entries, [...protection.protected, ...protection.unverifiable], this.now()).removed;
      report.compactedOperations = inImmediateTransaction(o.db, () => compactCompletedOperations(o.db, this.now()));
    });
    return report;
  }

  /** What the backups hold and use, for the local checks (VERM-178). */
  inventory(): BackupInventory {
    const entries = listPublishedBackups(this.paths.backups);
    const o = this.opened;
    let protection: BackupProtection | null = null;
    if (o?.kind === 'ready' && !this.recovering) {
      try {
        protection = backupProtection(entries, liveOperationStatuses(o.db));
      } catch {
        protection = null;
      }
    }
    return backupInventory(entries, protection);
  }

  close(): void {
    this.closeLive();
  }

  private liveState(): LiveState {
    const o = this.opened;
    if (o?.kind === 'ready') return 'ready';
    if (o?.kind === 'damaged') return 'damaged';
    if (o?.kind === 'unavailable' && (o.cause === 'newer-schema' || o.cause === 'newer-build')) return 'incompatible';
    if (!existsSync(this.paths.db)) return 'missing';
    return 'unavailable';
  }

  private destination(): DestinationState {
    const o = this.opened;
    const unfinished =
      o?.kind === 'ready'
        ? [...liveOperationStatuses(o.db)]
            .filter(([, status]) => (UNFINISHED_STATUSES as readonly string[]).includes(status))
            .map(([id, status]) => `${id}:${status}`)
            .sort()
        : [];
    return { state: this.liveState(), unfinished };
  }

  private preserveLive(): string {
    if (!existsSync(this.paths.db)) throw new Error('There is no live state database to preserve');
    return preserveOnce(this.paths.db, this.paths.damaged, this.now());
  }

  private closeLive(): void {
    if (this.opened?.kind === 'ready') {
      try {
        this.opened.db.close();
      } catch {
        /* already closed */
      }
    }
  }

  private installationIdForBackup(db: DatabaseSync): string {
    if (this.opened?.installationId) return this.opened.installationId;
    const row = db.prepare('SELECT installation_id FROM installation WHERE singleton = 1').get() as { installation_id: string } | undefined;
    return row?.installation_id ?? 'unknown';
  }
}

// ─── Restore participants supplied by the timer store ───────────────────────

/**
 * The timer and worklog safeguard (ADR-0015 D10): a restore is refused while
 * time from an earlier run is still to be logged, held or uncertain
 * (`timer-recovery-*.json` files in the data directory, VERM-168/206/207).
 * A restore never touches the tracker, so it never reverses a submitted worklog.
 */
/**
 * Why time from an earlier run may still be logged, held or uncertain: the
 * timer recovery records in the data directory (VERM-168/206/207). Empty when
 * there are none. Shared by restore and the migration preflight (ADR-0015 D10).
 */
export function timerWorklogBlockers(dataDir: string, action = 'restoring'): string[] {
  let pending: string[];
  try {
    pending = readdirSync(dataDir).filter((n) => /^timer-recovery-.+\.json$/.test(n));
  } catch {
    return ['The timer recovery records cannot be read, so held or uncertain worklogs cannot be ruled out'];
  }
  return pending.length > 0 ? [`${pending.length} recovered timer worklog(s) are held or uncertain; resolve them before ${action}`] : [];
}

export function timerSafeguardParticipant(dataDir: string): RestoreParticipant {
  return {
    name: 'timer-worklogs',
    inspect() {
      const blockers = timerWorklogBlockers(dataDir);
      if (blockers.length > 0) return { blockers };
      return {
        notes: [
          'Worklogs submitted since this backup was taken are recorded in the tracker, not locally; a restore never reverses them.',
        ],
      };
    },
  };
}
