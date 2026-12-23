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
import { DATA_BUILD, parseLocalStorageState } from '../../shared/storageActivation';
import {
  JOURNAL_TABLES,
  PROVENANCE_TABLES,
  provenanceTriggerProblems,
  STATE_APPLICATION_ID,
  STATE_MIGRATIONS,
  STATE_SCHEMA_VERSION,
  STATE_V5_TABLES,
  SCHEMA4_BASELINE_MINIMUM_BUILD,
  minimumBuildCompatibility,
  readMinimumBuild,
  recordMinimumBuildIn,
  WORKSPACE_TABLES,
  UNFINISHED_STATUSES,
  createSchema,
  isNewerStateDatabase,
  quarantineForeign,
  rowChecksum,
  stateTablesFor,
  statePaths,
  transitionOperation,
  verifyJournalChecksums,
  type JournalTable,
  type WorkspaceTable,
  type OperationRow,
  type OperationStatus,
  type StateMigration,
} from './stateDb';
import { checkIntegrity, classifyHeader, inImmediateTransaction, missingTables } from './sqliteStore';
import { listPublishedBackups, type BackupKind } from './stateBackup';
import { dismissalKey, type Dismissals } from '../../shared/boardConfig';
import { isValidWorkspaceId, parseWorkspaceDocument, type WorkspaceValidationError } from '../../shared/workspaceSchema';
import { quarantineWorkspaceIn, type QuarantineInput } from './workspaceStore';
import { checkProvenance, pruneUnprovenProvenance, type ProvenanceCheck, type ProvenanceNotKept, type ProvenanceRow } from './membershipProvenance';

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
      | 'incompatible'
      | 'stale-preview'
      | 'replacement-failed'
      | 'reopen-failed'
      | 'salvage-failed'
      | 'compatibility-unknown'
      | 'would-lower-minimum',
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
  /** Tables beyond the v1 journal and diagnostics whose restore this participant verifies. */
  covers?: string[];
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
    const missing = missingTables(db, stateTablesFor(header.version));
    if (missing.length > 0) return { ok: false, problem: `missing ${missing.join(', ')}` };
    if (header.version >= 5) {
      const triggers = provenanceTriggerProblems(db);
      if (triggers.length > 0) return { ok: false, problem: `its membership provenance cannot be trusted: ${triggers.join('; ')}` };
    }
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

/** `incompatible`: written by a newer Vermilian; never replaced, salvaged or changed. */
export type LiveState = 'ready' | 'damaged' | 'unavailable' | 'incompatible' | 'missing';

/** What a restore would replace: material to its confirmation. */
export interface DestinationState {
  state: LiveState;
  /** `<operation id>:<status>` for each unfinished operation in the live database. */
  unfinished: string[];
}

export interface RecoveryHooks {
  /** The live database's state as the store sees it now. */
  liveState(): LiveState;
  /** The live database's state and unfinished operations, for the confirmation. */
  destination(): DestinationState;
  /**
   * Runs `work` exclusively: no other state database write, backup, maintenance
   * or recovery runs while it does. Recovery never nests it.
   */
  exclusive<T>(work: () => T | Promise<T>): Promise<T>;
  /** Publishes and verifies a pre-recovery backup of the ready live database; returns its path. Called inside `exclusive`. */
  preRecoveryBackup(): Promise<string>;
  /** Preserves an existing, unusable live file in `state-damaged/` (idempotent); returns the directory. */
  preserveLive(): string;
  /** Closes the live connection, if any, before its file is replaced. */
  closeLive(): void;
  /** Reopens the store on the live file (verifying it as at start-up). */
  reopen(): void;
}

export interface RecoveryOptions {
  dataDir: string;
  /** This computer's installation ID (from the installation file). */
  installationId: string;
  participants?: RestoreParticipant[];
  /**
   * Participants a restore cannot be verified without. While one is missing,
   * every restore preview carries a blocker, so the restore refuses.
   */
  requiredParticipants?: string[];
  hooks: RecoveryHooks;
  now?: () => Date;
  platform?: NodeJS.Platform;
  currentVersion?: number;
  migrations?: Readonly<Record<number, StateMigration>>;
  /** This build's DATA_BUILD (tests only; default the shared constant). */
  dataBuild?: number;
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
  /** What the restore replaces; a change after the preview invalidates the confirmation. */
  destination: DestinationState;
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
  /**
   * Membership provenance in the restored database (v5): rows that still
   * prove their membership are kept; every other row is removed, so stale or
   * orphaned provenance is never reactivated. Removing a row withdraws proof
   * only; no membership is changed.
   */
  provenance: { kept: number; removed: ProvenanceNotKept[] };
}

/** What salvage did with membership provenance (v5). Carries IDs and reasons only. */
export interface SalvageProvenanceReport {
  /** Rows kept: checksum valid, operation salvaged, and proven against the salvaged operation, workspace, tracker and membership. */
  recovered: number;
  /** Rows read but contradicted by what was salvaged (checksum, operation, tracker or membership). */
  rejected: ProvenanceNotKept[];
  /**
   * Rows read whose operation or workspace was not salvaged, or whose
   * workspace's tracker cannot be determined; and every row, when the damaged
   * database's provenance triggers cannot be verified (withdrawnBecause).
   */
  cannotBeVerified: ProvenanceNotKept[];
  /** Rows that could not be read at all ('unknown' when not countable). */
  unreadable: number | 'unknown';
  /**
   * Why no provenance at all was taken from the damaged database: its
   * provenance triggers are missing, altered or unreadable, so a membership
   * could have been removed and independently re-added without its record
   * being withdrawn. Null when the triggers were verified (or the source has
   * no provenance table).
   */
  withdrawnBecause: string | null;
}

/**
 * What salvage found in one expected table of the damaged database:
 * - `missing`: the source's schema version requires it, and it is not there;
 * - `not-in-schema`: the source's (older) schema version never had it;
 * - `unreadable`: it is there, but no row could be read (its row count is unknown);
 * - `partial`: some rows could be read and some could not;
 * - `empty`: it was read in full and held no rows;
 * - `read`: it was read in full and held rows.
 */
export type SalvageTableStatus = 'missing' | 'not-in-schema' | 'unreadable' | 'partial' | 'empty' | 'read';

export interface SalvageTableReport {
  status: SalvageTableStatus;
  /** Rows written to the new database as they were. */
  recovered: number;
  /** Rows kept in `quarantined_workspace` instead (workspace tables only). */
  quarantined: number;
  /** Rows read but not kept: bad checksum, invalid, or orphaned. */
  rejected: number;
  /** Rows that could not be read; 'unknown' when the table could not be counted. */
  unreadable: number | 'unknown';
}

export interface SalvageResult {
  preservedDir: string;
  salvaged: Record<JournalTable, number>;
  /** Rows that could not be read, failed their checksum, or belong to an operation that was not salvaged. */
  rejected: Record<JournalTable, number>;
  /** Tables that could not be read at all: how many of their rows were lost is unknown. */
  unreadableTables: JournalTable[];
  /** Operations that steps, events or locks refer to, whose own record was not salvaged. */
  missingOperations: string[];
  /** Workspace configuration rows (v3): each document validated and secret-checked by workspaceSchema.ts. */
  workspaceRows: {
    salvaged: Record<WorkspaceTable, number>;
    /** Workspace rows kept in quarantine (invalid documents and their dismissals) and quarantine rows copied. */
    quarantined: Record<WorkspaceTable, number>;
    rejected: Record<WorkspaceTable, number>;
    unreadableTables: WorkspaceTable[];
    /** Workspace IDs whose dismissals were found with no readable workspace row; the rows stay in the preserved copy. */
    orphanedDismissals: { workspaceId: string | null; count: number }[];
    /** Quarantine payloads left out because they could not be shown to be free of secrets. */
    payloadsOmitted: number;
  };
  /** The damaged database's schema version (PRAGMA user_version); null when it could not be read. */
  sourceSchemaVersion: number | null;
  /** Every table the source's schema version requires, plus newer ones marked `not-in-schema`. */
  tables: Record<JournalTable | WorkspaceTable, SalvageTableReport>;
  /** Expected tables that were not in the damaged database at all. */
  missingTables: (JournalTable | WorkspaceTable)[];
  /** Why the salvage is incomplete, in words; empty when complete. Never carries a record's contents. */
  incompleteReasons: string[];
  /** True only when every expected table was read in full and every record was salvaged as it was. */
  complete: boolean;
  markedAppliedUnverified: string[];
  quarantined: string[];
  provenance: SalvageProvenanceReport;
}

interface Pending {
  preview: RestorePreview;
  staged: string;
}

export class StateRecovery {
  private get dataBuild(): number {
    return this.opts.dataBuild ?? DATA_BUILD;
  }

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
  preview(path: string): Promise<RestorePreview> {
    return this.opts.hooks.exclusive(async () => {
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
    });
  }

  /** Discards the pending preview, if any (never while a recovery runs). */
  cancel(): Promise<void> {
    return this.opts.hooks.exclusive(() => this.discardPending());
  }

  private discardPending(): void {
    if (this.pending) rmSync(this.pending.staged, { force: true });
    this.pending = null;
  }

  // An incompatible database (newer schema) is never replaced or changed by any recovery.
  private refuseIncompatible(): void {
    if (this.opts.hooks.liveState() === 'incompatible' || isNewerStateDatabase(this.paths.db, this.opts.currentVersion)) {
      throw new StateRecoveryError(
        'incompatible',
        'The state database was written by a newer version of Vermilian. It is not damaged and is never replaced or changed by an older version; open it with the newer version.',
      );
    }
    this.liveMinimum();
  }

  /**
   * The minimum build the live data requires (VERM-249, R1), established
   * without touching it, or a refusal. The highest of: the live database's
   * own record (read from a copy, its WAL included) and this computer's
   * workspace-storage.json record (machine-local `minimum_build`; a computer
   * that never migrated holds no more than the schema-4 baseline). When the
   * database's record is unknown (missing, invalid, unreadable, or the file
   * cannot be read at all), only the storage record settles it; when neither
   * does, the requirement is unknown and every recovery is refused. This
   * build's own DATA_BUILD is never substituted for a record.
   */
  private liveMinimum(): number {
    let fromDb: number | null = null;
    let dbUnknown: string | null = null;
    if (existsSync(this.paths.db)) {
      const c = minimumBuildCompatibility(this.paths.db, this.dataBuild);
      if (c.kind === 'incompatible') throw this.incompatibleBuild(c.minimum);
      if (c.kind === 'compatible') fromDb = c.minimum ?? 0;
      else if (c.version !== null && c.version >= 4) {
        // The schema requires the record and it cannot be read: unresolved,
        // whatever else is known. Nothing replaces such a database here.
        throw new StateRecoveryError(
          'compatibility-unknown',
          `The state database's minimum build cannot be established (${c.reason}), so whether a replacement would lower it is unknown. It is left in place, unchanged; replacing it is a separate, authorized operation.`,
        );
      } else dbUnknown = c.reason;
    }
    const stored = this.storageMinimum();
    if (stored.kind === 'unknown') {
      throw new StateRecoveryError(
        'compatibility-unknown',
        `This computer's minimum build cannot be established (${stored.reason}${dbUnknown ? `; the state database: ${dbUnknown}` : ''}), so no recovery can go ahead. Nothing was changed.`,
      );
    }
    if (stored.minimum > this.dataBuild) throw this.incompatibleBuild(stored.minimum);
    return Math.max(fromDb ?? 0, stored.minimum);
  }

  /** This computer's minimum build as workspace-storage.json records it. */
  private storageMinimum(): { kind: 'known'; minimum: number } | { kind: 'unknown'; reason: string } {
    let raw: string | null = null;
    try {
      raw = readFileSync(join(this.opts.dataDir, 'workspace-storage.json'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { kind: 'unknown', reason: `workspace-storage.json cannot be read: ${(err as Error).message}` };
    }
    const local = parseLocalStorageState(raw);
    if (local.state.mode === 'machine-local') {
      if (local.refusal === 'newer-build' && local.state.minimum_build) return { kind: 'known', minimum: local.state.minimum_build };
      if (local.corrupt || !local.state.minimum_build) return { kind: 'unknown', reason: 'workspace-storage.json does not record a valid minimum build' };
      return { kind: 'known', minimum: local.state.minimum_build };
    }
    if (local.corrupt) return { kind: 'unknown', reason: 'workspace-storage.json cannot be read' };
    // Never migrated: nothing above the schema-4 baseline can have been recorded.
    return { kind: 'known', minimum: SCHEMA4_BASELINE_MINIMUM_BUILD };
  }

  private incompatibleBuild(minimum: number): StateRecoveryError {
    return new StateRecoveryError(
      'incompatible',
      `This computer's data needs a newer version of Vermilian (minimum build ${minimum}; this version is build ${this.dataBuild}). It is never replaced or changed by an older version. Nothing was changed.`,
    );
  }

  /**
   * At the point of replacement, under the same exclusion: the live data's
   * requirement is established again, and the replacement must be one this
   * build may open that requires no less (ordinary recovery never lowers the
   * minimum build; rolling back below it is VERM-250's, never this path's).
   */
  private requireReplacementCompatible(replacement: string): void {
    const live = this.liveMinimum();
    const c = minimumBuildCompatibility(replacement, this.dataBuild);
    if (c.kind === 'incompatible') throw this.incompatibleBuild(c.minimum);
    if (c.kind === 'unknown') {
      throw new StateRecoveryError('compatibility-unknown', `The replacement's minimum build cannot be established (${c.reason}). Nothing was changed.`);
    }
    // A schema before v4 is migrated on reopen and gets the schema-4 baseline.
    const produced = c.minimum ?? SCHEMA4_BASELINE_MINIMUM_BUILD;
    if (produced < live) {
      throw new StateRecoveryError(
        'would-lower-minimum',
        `The replacement requires minimum build ${produced}, below this computer's ${live}. Ordinary recovery never lowers it; rolling back is a separate, authorized operation. Nothing was changed.`,
      );
    }
  }

  private async buildPreview(token: string, original: string, staged: string): Promise<RestorePreview> {
    const verification = verifyStateBackup(staged, this.opts.currentVersion, this.opts.migrations);
    if (!verification.ok) {
      throw new StateRecoveryError('verification-failed', `The backup failed verification and cannot be restored: ${verification.problem}`);
    }
    const facts = verification.facts;
    const foreign = facts.sourceInstallationId !== this.opts.installationId;
    const participants = this.opts.participants ?? [];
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
      const reports = await Promise.all(participants.map((p) => p.inspect(db, ctx)));
      const blockers = reports.flatMap((r) => r.blockers ?? []);
      // Data marked for a newer build, or whose required minimum build cannot
      // be read, is never restored by this one; nor is data that requires
      // less than this computer's (R1). A schema before v4 is migrated on
      // reopen and gets the schema-4 baseline.
      try {
        const minimum = readMinimumBuild(db, facts.schemaVersion) ?? SCHEMA4_BASELINE_MINIMUM_BUILD;
        if (minimum > this.dataBuild) {
          blockers.push(`The backup needs a newer version of Vermilian (minimum build ${minimum}; this version is build ${this.dataBuild})`);
        } else {
          try {
            const live = this.liveMinimum();
            if (minimum < live) blockers.push(`The backup requires minimum build ${minimum}, below this computer's ${live}; ordinary recovery never lowers it`);
          } catch (err) {
            blockers.push((err as Error).message);
          }
        }
      } catch (err) {
        blockers.push(`The backup's minimum build cannot be established, so whether this version may restore it is unknown: ${(err as Error).message}`);
      }
      // A check that does not exist is never taken for one that passed.
      const present = new Set(participants.map((p) => p.name));
      for (const name of this.opts.requiredParticipants ?? []) {
        if (!present.has(name)) blockers.push(`The ${name} check is not available, so this restore cannot be verified`);
      }
      const known = new Set<string>([...STATE_V5_TABLES, ...participants.flatMap((p) => p.covers ?? [])]);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
        .map((r) => r.name)
        .filter((t) => !known.has(t));
      if (tables.length > 0) {
        blockers.push(`The backup holds data no restore check covers yet (${tables.join(', ')}), so it cannot be verified`);
      }
      const liveState = this.opts.hooks.liveState();
      if (liveState === 'incompatible' || isNewerStateDatabase(this.paths.db, this.opts.currentVersion)) {
        blockers.push('This computer\'s state database was written by a newer version of Vermilian; it is never replaced by an older one');
      }
      return {
        token,
        backup: { ...facts, path: original, sha256: sha256File(staged), bytes: statSync(staged).size },
        destinationInstallationId: this.opts.installationId,
        foreign,
        liveState,
        destination: this.opts.hooks.destination(),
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
  apply(token: string, confirmation: RestoreConfirmation): Promise<RestoreResult> {
    return this.opts.hooks.exclusive(() => this.applyExclusive(token, confirmation));
  }

  private async applyExclusive(token: string, confirmation: RestoreConfirmation): Promise<RestoreResult> {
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
    this.refuseIncompatible();

    // The staged copy must still be what was previewed, everything the
    // confirmation covered must be unchanged, and the safeguards must pass now.
    if (sha256File(pending.staged) !== p.backup.sha256) {
      this.discardPending();
      throw new StateRecoveryError('verification-failed', 'The staged backup changed after it was previewed; preview it again');
    }
    const fresh = await this.buildPreview(p.token, p.backup.path, pending.staged);
    if (fresh.blockers.length > 0) {
      throw new StateRecoveryError('blocked', `The restore cannot go ahead: ${fresh.blockers.join('; ')}`);
    }
    if (material(fresh) !== material(p)) {
      this.discardPending();
      throw new StateRecoveryError(
        'stale-preview',
        'What the restore would change is no longer what was previewed (workspaces, credentials, operations or this computer\'s state); preview it again',
      );
    }

    const destinationKept = await this.keepDestination();

    // Build the restored file beside the live one, then put it in place.
    const tmp = `${this.paths.db}.restore-${randomUUID()}.tmp`;
    copyFileSync(pending.staged, tmp, fsConstants.COPYFILE_EXCL);
    let quarantined: string[];
    let markedAppliedUnverified: string[] = [];
    let provenance: RestoreResult['provenance'] = { kept: 0, removed: [] };
    try {
      const db = new DatabaseSync(tmp);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
        inImmediateTransaction(db, () => {
          db.exec('DELETE FROM backup_meta');
          markedAppliedUnverified = markOwnUnfinished(db, this.opts.installationId, this.now(), `restored from backup ${p.backup.sha256.slice(0, 12)}; outcome not recorded`);
          provenance = pruneUnprovenProvenance(db);
        });
        quarantined = quarantineForeign(db, this.opts.installationId, this.now)?.quarantined ?? [];
        const integrity = checkIntegrity(db, 'full');
        if (!integrity.ok || verifyJournalChecksums(db).length > 0) throw new Error('the restored database failed verification');
      } finally {
        db.close();
      }
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    this.discardPending();
    this.finish(tmp, 'restore', [destinationKept.path].filter((x): x is string => !!x));
    return { restoredFrom: p.backup.path, destinationKept, quarantined, markedAppliedUnverified, provenance };
  }

  /**
   * Salvages readable journal rows from the damaged live database into a new
   * one: rows that read back with a valid checksum are kept, every other row
   * is counted as rejected. Workspace configuration rows are validated as the
   * workspace store validates them (salvageWorkspaces). Every table the
   * source's schema version expects is accounted for; a missing or unreadable
   * one makes the salvage incomplete. Diagnostic data is not salvaged (it is
   * rebuilt).
   * The damaged file is preserved first and kept.
   */
  salvage(confirmation: { confirmed: boolean }): Promise<SalvageResult> {
    return this.opts.hooks.exclusive(() => this.salvageExclusive(confirmation));
  }

  private async salvageExclusive(confirmation: { confirmed: boolean }): Promise<SalvageResult> {
    if (!confirmation.confirmed) throw new StateRecoveryError('not-confirmed', 'Salvaging was not confirmed');
    this.refuseIncompatible();
    const state = this.opts.hooks.liveState();
    if (state !== 'damaged') throw new StateRecoveryError('not-damaged', 'Salvage applies only to a damaged state database');
    // Salvage builds its result from this database, so its own required
    // minimum-build record must be readable (R1): an unknown requirement is
    // never replaced by a guess. A schema before v4 predates the record.
    const sourceCompat = minimumBuildCompatibility(this.paths.db, this.dataBuild);
    if (sourceCompat.kind === 'unknown' && (sourceCompat.version === null || sourceCompat.version >= 4)) {
      throw new StateRecoveryError(
        'compatibility-unknown',
        `The damaged database's minimum build cannot be established (${sourceCompat.reason}), so it is not salvaged; it is left in place. Restore a backup, or start a new database.`,
      );
    }
    const salvageMinimum = this.liveMinimum();
    const preservedDir = this.opts.hooks.preserveLive();
    if (!existsSync(join(preservedDir, basename(this.paths.db)))) {
      throw new StateRecoveryError('destination-not-preserved', 'The damaged database was not preserved, so it is left in place');
    }
    this.opts.hooks.closeLive();

    const salvaged = Object.fromEntries(JOURNAL_TABLES.map((t) => [t, 0])) as Record<JournalTable, number>;
    const rejected = Object.fromEntries(JOURNAL_TABLES.map((t) => [t, 0])) as Record<JournalTable, number>;
    const unreadableTables: JournalTable[] = [];
    const counts = () => Object.fromEntries(WORKSPACE_TABLES.map((t) => [t, 0])) as Record<WorkspaceTable, number>;
    const workspaceRows: SalvageResult['workspaceRows'] = {
      salvaged: counts(),
      quarantined: counts(),
      rejected: counts(),
      unreadableTables: [],
      orphanedDismissals: [],
      payloadsOmitted: 0,
    };
    const tables = {} as Record<JournalTable | WorkspaceTable, SalvageTableReport>;
    const missingExpected: (JournalTable | WorkspaceTable)[] = [];
    let sourceSchemaVersion: number | null = null;
    const referenced = new Set<string>();
    const operations = new Set<string>();
    const tmp = `${this.paths.db}.salvage-${randomUUID()}.tmp`;
    let markedAppliedUnverified: string[] = [];
    let quarantined: string[];
    let provenance: SalvageProvenanceReport = { recovered: 0, rejected: [], cannotBeVerified: [], unreadable: 0, withdrawnBecause: null };
    let source: DatabaseSync;
    try {
      source = new DatabaseSync(join(preservedDir, basename(this.paths.db)), { readOnly: true });
    } catch (err) {
      this.opts.hooks.reopen();
      throw new StateRecoveryError('salvage-failed', `The damaged database cannot be opened at all: ${(err as Error).message}`);
    }
    try {
      const target = new DatabaseSync(tmp);
      try {
        target.exec('PRAGMA journal_mode = DELETE');
        inImmediateTransaction(target, () => {
          createSchema(target, this.opts.installationId, this.now(), this.opts.migrations, this.opts.currentVersion);
          const sourceTables = new Set(
            (source.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
          );
          // The tables to expect follow from the source's own schema version; when
          // that cannot be read, every table this version knows is expected.
          try {
            const v = Number((source.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
            sourceSchemaVersion = Number.isInteger(v) && v >= 1 ? v : null;
          } catch {
            sourceSchemaVersion = null;
          }
          const expected = new Set(stateTablesFor(sourceSchemaVersion ?? STATE_SCHEMA_VERSION));
          const scan = (table: JournalTable | WorkspaceTable): Row[] => {
            const report: SalvageTableReport = { status: 'not-in-schema', recovered: 0, quarantined: 0, rejected: 0, unreadable: 0 };
            tables[table] = report;
            if (!sourceTables.has(table)) {
              if (expected.has(table)) {
                report.status = 'missing';
                report.unreadable = 'unknown';
                missingExpected.push(table);
              }
              return [];
            }
            const r = readableRows(source, table);
            report.unreadable = r.unreadable;
            report.status = r.status === 'read' ? (r.rows.length === 0 ? 'empty' : 'read') : r.status;
            return r.rows;
          };
          let provenanceRows: Row[] = [];
          for (const table of JOURNAL_TABLES) {
            const rows = scan(table);
            // Provenance is checked against the salvaged workspaces, so it is copied after them.
            if ((PROVENANCE_TABLES as readonly string[]).includes(table)) {
              provenanceRows = rows;
              if (tables[table].status === 'unreadable') unreadableTables.push(table);
              if (typeof tables[table].unreadable === 'number') rejected[table] += tables[table].unreadable as number;
              continue;
            }
            const report = tables[table];
            if (report.status === 'unreadable') unreadableTables.push(table);
            if (typeof report.unreadable === 'number') rejected[table] += report.unreadable;
            for (const row of rows) {
              if (table !== 'operation' && row.operation_id != null) referenced.add(String(row.operation_id));
              const owned = table === 'operation' || table === 'workspace_lock' || operations.has(String(row.operation_id));
              if (row.checksum !== rowChecksum(table, row) || !owned) {
                rejected[table]++;
                report.rejected++;
                continue;
              }
              insertRow(target, table, row);
              if (table === 'operation') operations.add(String(row.operation_id));
              salvaged[table]++;
              report.recovered++;
            }
          }
          this.salvageWorkspaces(target, scan, tables, workspaceRows);
          // Provenance is only as good as the triggers that withdraw it: with one
          // missing or altered in the damaged database, a membership could have
          // been removed and re-added without its record being withdrawn. Then
          // no record from that source is trusted (fail closed).
          const withdrawnBecause = sourceTables.has('membership_provenance') ? sourceProvenanceTriggerProblem(source) : null;
          provenance = salvageProvenance(target, provenanceRows, operations, tables.membership_provenance, withdrawnBecause);
          salvaged.membership_provenance += provenance.recovered;
          rejected.membership_provenance += provenance.rejected.length + provenance.cannotBeVerified.length;
          // The minimum build survives salvage (R1): the salvaged database
          // requires what the live data required (liveMinimum, established
          // before anything was changed), never less.
          recordMinimumBuildIn(target, salvageMinimum, this.now());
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
    } catch (err) {
      rmSync(tmp, { force: true });
      source.close();
      this.opts.hooks.reopen();
      if (err instanceof StateRecoveryError) throw err;
      throw new StateRecoveryError('salvage-failed', `Salvage failed; the damaged database is unchanged: ${(err as Error).message}`);
    }
    source.close();
    this.refuseIncompatible();
    this.finish(tmp, 'salvage', [preservedDir]);
    const missingOperations = [...referenced].filter((id) => !operations.has(id)).sort();
    const incompleteReasons = salvageIncompleteReasons(sourceSchemaVersion, tables, missingOperations, workspaceRows, provenance);
    return {
      preservedDir,
      salvaged,
      rejected,
      unreadableTables,
      workspaceRows,
      sourceSchemaVersion,
      tables,
      missingTables: missingExpected,
      incompleteReasons,
      missingOperations,
      complete: incompleteReasons.length === 0,
      markedAppliedUnverified,
      quarantined,
      provenance,
    };
  }

  /**
   * Workspace configuration (v3), through the same validation as the
   * workspace store: a row is written as it was (ID, revision, state, unknown
   * fields) only when its document, with its dismissals, passes
   * parseWorkspaceDocument and belongs to that row. Any other readable row is
   * quarantined with its validation errors, secret-shaped values redacted, its
   * dismissals inside it; nothing invalid reaches `workspace`. Existing
   * quarantine records are sanitised again. Dismissals with no readable
   * workspace row are reported as orphaned and left in the preserved copy.
   */
  private salvageWorkspaces(
    target: DatabaseSync,
    scan: (table: WorkspaceTable) => Row[],
    tables: Record<JournalTable | WorkspaceTable, SalvageTableReport>,
    out: SalvageResult['workspaceRows'],
  ): void {
    const at = this.now().toISOString();
    const wsRows = scan('workspace');
    const dismissalRows = scan('workspace_dismissal');
    const quarantineRows = scan('quarantined_workspace');
    for (const t of WORKSPACE_TABLES) if (tables[t].status === 'unreadable') out.unreadableTables.push(t);
    const byWorkspace = new Map<string, Row[]>();
    for (const d of dismissalRows) {
      const key = String(d.workspace_id);
      byWorkspace.set(key, [...(byWorkspace.get(key) ?? []), d]);
    }
    const count = (t: WorkspaceTable, k: 'recovered' | 'quarantined' | 'rejected', n = 1) => {
      tables[t][k] += n;
      out[k === 'recovered' ? 'salvaged' : k][t] += n;
    };
    const quarantine = (input: QuarantineInput, when = at): void => {
      if (input.quarantineId !== undefined && target.prepare('SELECT 1 FROM quarantined_workspace WHERE quarantine_id = ?').get(input.quarantineId)) {
        input = { ...input, quarantineId: undefined };
      }
      target.exec('SAVEPOINT salvage_quarantine');
      try {
        const id = quarantineWorkspaceIn(target, input, when);
        target.exec('RELEASE salvage_quarantine');
        const kept = target.prepare('SELECT document FROM quarantined_workspace WHERE quarantine_id = ?').get(id) as { document: string };
        if (kept.document === '') out.payloadsOmitted++;
      } catch (err) {
        target.exec('ROLLBACK TO salvage_quarantine');
        target.exec('RELEASE salvage_quarantine');
        throw err;
      }
    };
    // Existing quarantine records first, keeping their IDs and times: sanitised again, as any new one is.
    for (const row of quarantineRows) {
      let recorded: WorkspaceValidationError[];
      try {
        const e = JSON.parse(String(row.errors)) as unknown;
        if (!Array.isArray(e)) throw new Error('not a list');
        recorded = e.map((x) => (x && typeof x === 'object' ? (x as WorkspaceValidationError) : { path: '', code: 'invalid', message: '' }));
      } catch {
        recorded = [{ path: '', code: 'malformed', message: 'The recorded validation errors could not be read.' }];
      }
      quarantine({
        raw: String(row.document ?? ''),
        source: typeof row.source === 'string' && row.source ? row.source : 'salvage',
        errors: recorded,
        workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : null,
        originOperationId: typeof row.origin_operation_id === 'string' ? row.origin_operation_id : null,
        quarantineId: Number.isInteger(row.quarantine_id) && Number(row.quarantine_id) > 0 ? Number(row.quarantine_id) : undefined,
      }, typeof row.quarantined_at === 'string' && row.quarantined_at ? row.quarantined_at : at);
      count('quarantined_workspace', 'quarantined');
    }
    const seen = new Set<string>();
    for (const row of wsRows) {
      const id = typeof row.id === 'string' ? row.id : null;
      const own = id !== null && !seen.has(id) ? (byWorkspace.get(id) ?? []) : [];
      if (id !== null) seen.add(id);
      let value: unknown;
      let errors: WorkspaceValidationError[] = [];
      try {
        value = JSON.parse(String(row.document));
      } catch {
        value = undefined;
        errors = [{ path: '', code: 'malformed', message: 'The stored workspace is not valid JSON.' }];
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const dismissals: Dismissals = {};
        for (const d of own) {
          dismissals[dismissalKey(String(d.workspace_id), String(d.issue_id))] = {
            workspace: String(d.workspace_id),
            issueId: String(d.issue_id),
            dismissedWeekOf: String(d.dismissed_week_of),
          };
        }
        value = { ...(value as Record<string, unknown>), dismissals };
        const parsed = parseWorkspaceDocument(value);
        if (!parsed.ok) errors = parsed.errors;
        else if (parsed.document.workspaceId !== id) {
          errors = [{ path: 'workspaceId', code: 'invalid', message: 'The stored document belongs to a different workspace than its row.' }];
        }
      } else if (errors.length === 0) {
        errors = [{ path: '', code: 'invalid', message: 'A workspace must be a JSON object.' }];
      }
      if (errors.length === 0) {
        try {
          target.exec('SAVEPOINT salvage_workspace');
          insertRow(target, 'workspace', row);
          for (const d of own) insertRow(target, 'workspace_dismissal', d);
          target.exec('RELEASE salvage_workspace');
          count('workspace', 'recovered');
          count('workspace_dismissal', 'recovered', own.length);
          continue;
        } catch {
          target.exec('ROLLBACK TO salvage_workspace');
          target.exec('RELEASE salvage_workspace');
          errors = [{ path: '', code: 'invalid', message: 'The stored row (revision, state or dates) is not one this version accepts.' }];
        }
      }
      // Invalid: quarantined with its dismissals inside it, never activated.
      quarantine({
        raw: value === undefined ? row.document : value,
        source: 'salvage',
        errors,
        workspaceId: id,
        originOperationId: typeof row.origin_operation_id === 'string' ? row.origin_operation_id : null,
      });
      count('workspace', 'quarantined');
      count('workspace_dismissal', 'quarantined', own.length);
    }
    // Dismissals whose workspace row could not be read (or never existed): reported, never attached elsewhere.
    for (const [workspaceId, rows] of byWorkspace) {
      if (seen.has(workspaceId)) continue;
      out.orphanedDismissals.push({ workspaceId: isValidWorkspaceId(workspaceId) ? workspaceId : null, count: rows.length });
      count('workspace_dismissal', 'rejected', rows.length);
    }
  }

  /**
   * Starts a new, empty state database, only after the user has confirmed that
   * unresolved records may be lost. An existing file is preserved first and
   * kept; a ready or incompatible database is never replaced this way.
   */
  startNew(confirmation: { acceptLossOfUnresolvedRecords: boolean }): Promise<{ preservedDir: string | null }> {
    return this.opts.hooks.exclusive(() => {
      if (!confirmation.acceptLossOfUnresolvedRecords) {
        throw new StateRecoveryError('not-confirmed', 'Starting a new state database needs confirmation that unresolved records may be lost');
      }
      this.refuseIncompatible();
      const state = this.opts.hooks.liveState();
      if (state === 'ready') throw new StateRecoveryError('not-damaged', 'The state database is usable; it is not replaced');
      const minimum = this.liveMinimum();
      const preservedDir = existsSync(this.paths.db) ? this.opts.hooks.preserveLive() : null;
      if (preservedDir && !existsSync(join(preservedDir, basename(this.paths.db)))) {
        throw new StateRecoveryError('destination-not-preserved', 'The damaged database was not preserved, so it is left in place');
      }
      const tmp = `${this.paths.db}.new-${randomUUID()}.tmp`;
      try {
        const db = new DatabaseSync(tmp);
        try {
          db.exec('PRAGMA journal_mode = DELETE');
          inImmediateTransaction(db, () => {
            createSchema(db, this.opts.installationId, this.now(), this.opts.migrations, this.opts.currentVersion);
            // The new database requires what the data it replaces required (R1).
            recordMinimumBuildIn(db, minimum, this.now());
          });
        } finally {
          db.close();
        }
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      this.finish(tmp, 'start-new', preservedDir ? [preservedDir] : []);
      return { preservedDir };
    });
  }

  // Keeps the destination's existing state before anything replaces it.
  private async keepDestination(): Promise<RestoreResult['destinationKept']> {
    const state = this.opts.hooks.liveState();
    try {
      if (state === 'ready') return { kind: 'pre-recovery-backup', path: await this.opts.hooks.preRecoveryBackup() };
      if (existsSync(this.paths.db)) {
        const dir = this.opts.hooks.preserveLive();
        if (!existsSync(join(dir, basename(this.paths.db)))) throw new Error('the preserved copy is missing');
        return { kind: 'preserved', path: dir };
      }
      return { kind: 'none', path: null };
    } catch (err) {
      throw new StateRecoveryError(
        'destination-not-preserved',
        `This computer's existing state could not be backed up first, so nothing was restored: ${(err as Error).message}`,
      );
    }
  }

  // Puts the verified file in place and reopens on it. Success is reported only
  // once the replacement is durable and the reopened database passed the
  // start-up verification; otherwise the actual state and what was kept are
  // reported, and nothing is deleted.
  private finish(tmp: string, what: string, kept: string[]): void {
    const keptText = kept.length ? ` Kept: ${kept.join(', ')}.` : '';
    try {
      this.requireReplacementCompatible(tmp);
    } catch (err) {
      rmSync(tmp, { force: true });
      this.opts.hooks.reopen();
      throw err;
    }
    let replaced = false;
    try {
      this.install(tmp, () => (replaced = true));
    } catch (err) {
      rmSync(tmp, { force: true });
      this.opts.hooks.reopen();
      throw new StateRecoveryError(
        'replacement-failed',
        `The ${what} ${replaced ? 'replaced the state database, but the replacement could not be made durable' : 'could not replace the state database'}: ${(err as Error).message}. The state database is now ${this.opts.hooks.liveState()}.${keptText}`,
      );
    }
    try {
      this.opts.hooks.reopen();
    } catch (err) {
      throw new StateRecoveryError(
        'reopen-failed',
        `The ${what} replaced the state database, but it could not be reopened: ${(err as Error).message}.${keptText}`,
      );
    }
    const state = this.opts.hooks.liveState();
    if (state !== 'ready') {
      throw new StateRecoveryError(
        'reopen-failed',
        `The ${what} replaced the state database, but it did not pass verification when reopened; it is now ${state}.${keptText}`,
      );
    }
  }

  // Flushed, the old side files removed (a stale -wal must never be applied to
  // the new file), renamed over the live name, and the directory flushed where
  // the platform supports it; a failed flush there is an error.
  private install(tmp: string, onRenamed: () => void): void {
    fsyncFile(tmp);
    this.opts.hooks.closeLive();
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(this.paths.db + suffix, { force: true });
    renameSync(tmp, this.paths.db);
    onRenamed();
    if (directorySyncSupported(this.opts.platform)) fsyncDirectory(this.opts.dataDir);
  }
}

// The parts of a preview a confirmation covers.
function material(p: RestorePreview): string {
  return JSON.stringify([p.foreign, p.liveState, p.destination, p.unfinishedOperations, p.workspaces, p.credentialProblems]);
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
// cannot be scanned in one pass, rows are read one rowid at a time and the
// unreadable ones are counted; past the scan limit the count is unknown.
const ROWID_SCAN_LIMIT = 1_000_000;
function readableRows(
  db: DatabaseSync,
  table: JournalTable | WorkspaceTable,
): { rows: Row[]; status: 'read' | 'partial' | 'unreadable'; unreadable: number | 'unknown' } {
  try {
    return { rows: db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Row[], status: 'read', unreadable: 0 };
  } catch {
    // fall through to a row-by-row read
  }
  let maxRowid: number;
  try {
    maxRowid = Number((db.prepare(`SELECT max(rowid) AS m FROM ${table}`).get() as { m: number | null }).m ?? 0);
  } catch {
    return { rows: [], status: 'unreadable', unreadable: 'unknown' };
  }
  const rows: Row[] = [];
  let unreadable = 0;
  const one = db.prepare(`SELECT * FROM ${table} WHERE rowid = ?`);
  for (let rowid = 1; rowid <= Math.min(maxRowid, ROWID_SCAN_LIMIT); rowid++) {
    try {
      const row = one.get(rowid) as Row | undefined;
      if (row) rows.push(row);
    } catch {
      unreadable++;
    }
  }
  const unknown = maxRowid > ROWID_SCAN_LIMIT;
  if (rows.length === 0 && (unreadable > 0 || unknown)) return { rows, status: 'unreadable', unreadable: unknown ? 'unknown' : unreadable };
  // A full scan failed, so something in the table is damaged even when every rowid read back.
  return { rows, status: 'partial', unreadable: unknown ? 'unknown' : unreadable };
}

/** Why a salvage is incomplete, in words that never carry a record's contents. */
function salvageIncompleteReasons(
  sourceSchemaVersion: number | null,
  tables: Record<string, SalvageTableReport>,
  missingOperations: string[],
  ws: SalvageResult['workspaceRows'],
  provenance?: SalvageProvenanceReport,
): string[] {
  const reasons: string[] = [];
  if (sourceSchemaVersion === null) reasons.push('The damaged database\'s schema version could not be read; every current table was expected.');
  for (const [table, r] of Object.entries(tables)) {
    const lost = r.unreadable === 'unknown' ? 'an unknown number of' : String(r.unreadable);
    if (r.status === 'missing') reasons.push(`Table ${table} is missing from the damaged database; its records could not be recovered.`);
    else if (r.status === 'unreadable') reasons.push(`Table ${table} could not be read; ${lost} records were lost.`);
    else if (r.status === 'partial') reasons.push(`Table ${table} was only partly readable; ${lost} unreadable records.`);
    if (r.rejected > 0) reasons.push(`Table ${table}: ${r.rejected} records were read but not kept.`);
  }
  if ((tables.workspace?.quarantined ?? 0) > 0) {
    reasons.push(`${tables.workspace.quarantined} workspace documents failed validation and were quarantined, not activated.`);
  }
  if (ws.payloadsOmitted > 0) reasons.push(`${ws.payloadsOmitted} quarantined documents were left out because they could not be shown to be free of secrets.`);
  if (ws.orphanedDismissals.length > 0) {
    reasons.push(`Dismissals for ${ws.orphanedDismissals.length} workspaces had no readable workspace; they stay in the preserved copy.`);
  }
  if (missingOperations.length > 0) reasons.push(`${missingOperations.length} operations are referenced but were not salvaged.`);
  if (provenance && provenance.rejected.length > 0) {
    reasons.push(`${provenance.rejected.length} membership provenance records were contradicted by the salvaged data and were not kept; those memberships are kept but not proven to be any operation's.`);
  }
  if (provenance?.withdrawnBecause) {
    reasons.push(`No membership provenance was taken from the damaged database, because ${provenance.withdrawnBecause}; its memberships are kept but not proven to be any operation's.`);
  }
  if (provenance && provenance.cannotBeVerified.length > 0) {
    reasons.push(`${provenance.cannotBeVerified.length} membership provenance records could not be verified and were not kept; those memberships are kept but not proven to be any operation's.`);
  }
  return reasons;
}

/**
 * Copies the damaged database's membership provenance into the salvage
 * target, after its operations and workspaces: a row is kept only when its
 * checksum is valid, its operation was salvaged, and it proves its membership
 * against the salvaged operation, workspace, tracker and membership
 * (membershipProvenance.ts). When the damaged database's provenance
 * triggers cannot be verified, no row is kept at all (withdrawnBecause).
 * Ownership is never reconstructed from a project's presence: a membership
 * without a kept row is not proven to be any operation's, so Discard keeps it.
 */
function salvageProvenance(
  target: DatabaseSync,
  rows: Row[],
  operations: ReadonlySet<string>,
  report: SalvageTableReport,
  withdrawnBecause: string | null,
): SalvageProvenanceReport {
  const out: SalvageProvenanceReport = { recovered: 0, rejected: [], cannotBeVerified: [], unreadable: report.unreadable, withdrawnBecause };
  for (const row of rows) {
    const ids = { workspaceId: String(row.workspace_id), projectId: String(row.project_id) };
    let check: ProvenanceCheck;
    if (withdrawnBecause !== null) check = { ok: false, outcome: 'cannot-be-verified', reason: `withdrawn: ${withdrawnBecause}` };
    else if (row.checksum !== rowChecksum('membership_provenance', row)) check = { ok: false, outcome: 'rejected', reason: 'the record fails its checksum' };
    else if (!operations.has(String(row.operation_id))) check = { ok: false, outcome: 'cannot-be-verified', reason: `its operation ${String(row.operation_id)} was not salvaged` };
    else check = checkProvenance(target, row as unknown as ProvenanceRow);
    if (check.ok) {
      insertRow(target, 'membership_provenance', row);
      out.recovered++;
      report.recovered++;
      continue;
    }
    (check.outcome === 'rejected' ? out.rejected : out.cannotBeVerified).push({ ...ids, outcome: check.outcome, reason: check.reason });
    report.rejected++;
  }
  return out;
}

/**
 * Why the damaged database's provenance cannot be trusted at all, or null
 * when its provenance triggers are present as this build creates them.
 */
function sourceProvenanceTriggerProblem(source: DatabaseSync): string | null {
  let problems: string[];
  try {
    problems = provenanceTriggerProblems(source);
  } catch (err) {
    return `its provenance triggers cannot be determined (${(err as Error).message})`;
  }
  return problems.length === 0 ? null : `its provenance triggers cannot be trusted: ${problems.join('; ')}`;
}

function insertRow(db: DatabaseSync, table: JournalTable | WorkspaceTable, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...columns.map((c) => row[c] as string | number | null),
  );
}
