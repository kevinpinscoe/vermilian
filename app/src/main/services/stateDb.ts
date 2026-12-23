// The state database, `vermilian-state.sqlite` (ADR-0014 §4–§7, VERM-175).
//
// Two kinds of data in one file:
//   - diagnostic data (`run`, `finding`, `verification`): rebuildable by
//     running the checks again; covered by the backups but never relied on;
//   - durable operation records (`operation`, `operation_step`,
//     `operation_event`, the operation journal, and `workspace_lock`): NOT
//     rebuildable. They record intended changes that may still be
//     unresolved, so every row carries a SHA-256 checksum of its own
//     canonical fields, verified on read and on restore.
//
// Schema v2 (VERM-244, ADR-0015 D13) adds what a coordinated local operation
// records beside its journal rows: the before- and after-image of every item
// it may change (`operation_image`), the backups that protect it
// (`operation_backup`), and the recovery actions Kevin chooses for it
// (`recovery_action`, `recovery_step`). They are journal rows too, each
// checksummed.
//
// This file holds the schema, the checksums, the installation ID, opening
// with damage detection and preservation, and the fail-closed rules. The
// journal protocol itself (how operations move through their states) is
// VERM-176's; the row helpers here are the primitives it builds on.
//
// Opening never deletes, recreates or overwrites an existing file. A file
// that fails its header, quick_check, journal tables or row checksums is
// copied with its side files to `state-damaged/<UTC>/` and left in place,
// untouched, and the store reports itself damaged (fail closed).
//
// Uses Node's built-in `node:sqlite`; no Electron import, so it runs under
// vitest. Callers pass every path.

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeFileAtomicSync } from './stateFiles';
import { applyDurabilitySettings, DurabilitySettingsError, verifyDurabilitySettings } from './sqliteDurability';
import { DATA_BUILD } from '../../shared/storageActivation';
import {
  checkIntegrity,
  classifyHeader,
  inImmediateTransaction,
  isCorruptionError,
  isNotADatabaseError,
  missingTables,
  preserveDamagedDatabase,
  type StoreHeader,
} from './sqliteStore';

/** File name inside Vermilian's user-data directory. */
export const STATE_DB_FILENAME = 'vermilian-state.sqlite';
/** Verified, durably published backups (ADR-0014 §5). */
export const STATE_BACKUP_DIRNAME = 'state-backups';
/** Preserved damaged databases, kept until Kevin authorizes their removal. */
export const STATE_DAMAGED_DIRNAME = 'state-damaged';
/**
 * This computer's installation ID, outside the database so that it can still
 * be read, and a restored database from another computer recognized, when
 * the database itself is damaged or missing.
 */
export const INSTALLATION_FILENAME = 'vermilian-installation.json';
/**
 * Written once the state database has first been created and committed: from
 * then on a missing or empty database is lost data, never a new installation.
 */
export const STATE_INITIALIZED_FILENAME = 'vermilian-state-initialized.json';

/** PRAGMA application_id for the state database: ASCII "VRMS". */
export const STATE_APPLICATION_ID = 0x5652_4d53;
/** Schema version written to PRAGMA user_version. */
export const STATE_SCHEMA_VERSION = 5;

export const OPERATION_STATUSES = [
  'pending',
  'applying',
  'applied-unverified',
  'completed',
  'state-verified',
  'failed',
  'unresolved',
  'quarantined',
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

/** Not yet final: a restore or another installation's database must not leave these to be replayed. */
export const UNFINISHED_STATUSES: readonly OperationStatus[] = ['pending', 'applying', 'applied-unverified', 'unresolved'];

/**
 * Statuses whose recoverable records must be kept (backup retention never
 * removes their last recovery points) until the operation is explicitly
 * resolved or its removal authorized: the unfinished ones, and failed and
 * quarantined ones, which are final for execution but not resolved. Kept
 * separate from UNFINISHED_STATUSES, which drives execution and recovery.
 */
export const PRESERVED_STATUSES: readonly OperationStatus[] = [...UNFINISHED_STATUSES, 'failed', 'quarantined'];

export const UNRESOLVED_REASONS = ['original-state', 'conflict', 'unavailable', 'unobservable'] as const;
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

export const OPERATION_OWNERS = ['membership', 'import', 'config', 'repair', 'workspace'] as const;
export type OperationOwner = (typeof OPERATION_OWNERS)[number];

export const STEP_STATUSES = ['planned', 'applying', 'succeeded', 'rejected', 'uncertain'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Schema v1. */
export const STATE_SCHEMA_V1 = `
CREATE TABLE installation (
  singleton       INTEGER PRIMARY KEY CHECK (singleton = 1),
  installation_id TEXT    NOT NULL CHECK (length(installation_id) = 36),
  created_at      TEXT    NOT NULL
) STRICT;

-- One row in a published backup, none in the live database: what the backup
-- is, read from inside the file rather than from its name.
CREATE TABLE backup_meta (
  singleton       INTEGER PRIMARY KEY CHECK (singleton = 1),
  kind            TEXT    NOT NULL,
  taken_at        TEXT    NOT NULL,
  installation_id TEXT    NOT NULL,
  operation_id    TEXT
) STRICT;

-- Diagnostic data (rebuildable).
CREATE TABLE run (
  run_id      TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  outcome     TEXT CHECK (outcome IN ('complete', 'cancelled', 'failed'))
) STRICT;

CREATE TABLE finding (
  finding_id    TEXT PRIMARY KEY,
  check_id      TEXT NOT NULL,
  severity      TEXT NOT NULL,
  subject       TEXT NOT NULL,
  detail        TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_run_id   TEXT,
  resolved_at   TEXT
) STRICT;

CREATE TABLE verification (
  verification_id TEXT PRIMARY KEY,
  subject         TEXT NOT NULL,
  verified_at     TEXT NOT NULL,
  result          TEXT NOT NULL,
  detail          TEXT
) STRICT;

-- The operation journal (durable).
CREATE TABLE operation (
  operation_id      TEXT PRIMARY KEY,
  installation_id   TEXT NOT NULL,
  kind              TEXT NOT NULL,
  owner             TEXT NOT NULL CHECK (owner IN (${list(OPERATION_OWNERS)})),
  workspace_id      TEXT,
  tracker_context   TEXT,
  intent            TEXT,
  base_state        TEXT,
  status            TEXT NOT NULL CHECK (status IN (${list(OPERATION_STATUSES)})),
  unresolved_reason TEXT CHECK (unresolved_reason IS NULL OR unresolved_reason IN (${list(UNRESOLVED_REASONS)})),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  compacted_at      TEXT,
  checksum          TEXT NOT NULL,
  CHECK ((status = 'unresolved') = (unresolved_reason IS NOT NULL))
) STRICT;

CREATE TABLE operation_step (
  operation_id TEXT    NOT NULL REFERENCES operation (operation_id),
  step_no      INTEGER NOT NULL CHECK (step_no >= 1),
  description  TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN (${list(STEP_STATUSES)})),
  outcome      TEXT,
  updated_at   TEXT    NOT NULL,
  checksum     TEXT    NOT NULL,
  PRIMARY KEY (operation_id, step_no)
) STRICT;

CREATE TABLE operation_event (
  event_id     INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operation (operation_id),
  at           TEXT NOT NULL,
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  note         TEXT,
  checksum     TEXT NOT NULL
) STRICT;

CREATE INDEX operation_event_by_operation ON operation_event (operation_id, event_id);

-- A workspace held by an unfinished coordinated operation. Invariant for
-- VERM-176: every unfinished coordinated operation that affects a workspace
-- holds that workspace's lock until the operation is final, so the lock table
-- alone tells whether a local Runway edit can interfere with one.
CREATE TABLE workspace_lock (
  workspace_id TEXT PRIMARY KEY CHECK (length(workspace_id) > 0),
  operation_id TEXT NOT NULL,
  acquired_at  TEXT NOT NULL,
  checksum     TEXT NOT NULL
) STRICT;
`;

/** The stores a coordinated local operation can change (ADR-0015 D13). */
export const COORDINATED_STORES = ['state', 'runway', 'preferences'] as const;
export type CoordinatedStore = (typeof COORDINATED_STORES)[number];
export const RECOVERY_KINDS = ['complete', 'discard'] as const;
export type RecoveryKind = (typeof RECOVERY_KINDS)[number];
export const RECOVERY_STATUSES = ['running', 'completed', 'superseded'] as const;
export type RecoveryStatus = (typeof RECOVERY_STATUSES)[number];

/**
 * Schema v2 additions (VERM-244). An image value is the item's canonical
 * text; NULL means the item is absent. Each value also carries its SHA-256
 * (of the text, or of the absent marker), and each row its row checksum.
 */
export const STATE_SCHEMA_V2_ADDITIONS = `
CREATE TABLE operation_image (
  operation_id  TEXT    NOT NULL REFERENCES operation (operation_id),
  step_no       INTEGER NOT NULL CHECK (step_no >= 1),
  store         TEXT    NOT NULL CHECK (store IN (${list(COORDINATED_STORES)})),
  workspace_id  TEXT    NOT NULL CHECK (length(workspace_id) > 0),
  item_key      TEXT    NOT NULL CHECK (length(item_key) > 0),
  before_value  TEXT,
  before_sha256 TEXT    NOT NULL,
  after_value   TEXT,
  after_sha256  TEXT    NOT NULL,
  checksum      TEXT    NOT NULL,
  PRIMARY KEY (operation_id, store, workspace_id, item_key)
) STRICT;

CREATE TABLE operation_backup (
  operation_id TEXT NOT NULL REFERENCES operation (operation_id),
  store        TEXT NOT NULL CHECK (store IN (${list(COORDINATED_STORES)})),
  name         TEXT NOT NULL CHECK (length(name) > 0),
  sha256       TEXT NOT NULL,
  recorded_at  TEXT NOT NULL,
  checksum     TEXT NOT NULL,
  PRIMARY KEY (operation_id, store, name)
) STRICT;

CREATE TABLE recovery_action (
  action_id    TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operation (operation_id),
  kind         TEXT NOT NULL CHECK (kind IN (${list(RECOVERY_KINDS)})),
  status       TEXT NOT NULL CHECK (status IN (${list(RECOVERY_STATUSES)})),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  note         TEXT,
  checksum     TEXT NOT NULL
) STRICT;

CREATE TABLE recovery_step (
  action_id    TEXT    NOT NULL REFERENCES recovery_action (action_id),
  operation_id TEXT    NOT NULL REFERENCES operation (operation_id),
  step_no      INTEGER NOT NULL CHECK (step_no >= 1),
  status       TEXT    NOT NULL CHECK (status IN ('planned', 'applied')),
  updated_at   TEXT    NOT NULL,
  checksum     TEXT    NOT NULL,
  PRIMARY KEY (action_id, step_no)
) STRICT;
`;

/** A workspace row's state (ADR-0015 D2). Only `ready` workspaces are shown and activatable. */
export const WORKSPACE_STATES = ['ready', 'importing', 'migrating', 'quarantined'] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

/**
 * Schema v3 additions (VERM-245, ADR-0015 D2–D4): machine-local workspace
 * configuration. `workspace.document` is the WorkspaceDocument JSON without
 * its dismissals, which are rows of `workspace_dismissal`; `revision` rises
 * with every change to either. IDs are kept as they are (new ones are `ws-`
 * and 12 hex digits; older `workspace-…` IDs are preserved, D3).
 * `quarantined_workspace` keeps documents that
 * fail validation, for later repair or import (secret-shaped values redacted).
 */
export const STATE_SCHEMA_V3_ADDITIONS = `
CREATE TABLE workspace (
  id                  TEXT    PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9-]*' AND id NOT GLOB '-*' AND id NOT GLOB '*-' AND id NOT GLOB '*--*'),
  document            TEXT    NOT NULL CHECK (json_valid(document)),
  revision            INTEGER NOT NULL CHECK (revision >= 1),
  state               TEXT    NOT NULL CHECK (state IN (${list(WORKSPACE_STATES)})),
  origin_operation_id TEXT,
  updated_at          TEXT    NOT NULL
) STRICT;

CREATE TABLE workspace_dismissal (
  workspace_id      TEXT NOT NULL REFERENCES workspace (id),
  issue_id          TEXT NOT NULL CHECK (length(issue_id) > 0),
  dismissed_week_of TEXT NOT NULL,
  PRIMARY KEY (workspace_id, issue_id)
) STRICT;

CREATE TABLE quarantined_workspace (
  quarantine_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id        TEXT,
  source              TEXT    NOT NULL CHECK (length(source) > 0),
  document            TEXT    NOT NULL,
  errors              TEXT    NOT NULL CHECK (json_valid(errors)),
  origin_operation_id TEXT,
  quarantined_at      TEXT    NOT NULL
) STRICT;
`;

/**
 * Schema v4 additions (VERM-249, ADR-0015 D10, R1): the lowest data build
 * (DATA_BUILD) that may open this database, one required row. Creation and
 * the v3 to v4 migration write the schema-4 baseline; the machine-local
 * migration (VERM-252) and later builds only ever raise it. A build below the
 * recorded minimum refuses the database untouched; a v4 database whose row is
 * missing, invalid or unreadable has an unknown minimum and is refused too.
 * Schemas before v4 have no record and are compatible (they predate it). The
 * schema version itself stops every build from before v4.
 */
export const SCHEMA4_BASELINE_MINIMUM_BUILD = 1;
export const STATE_SCHEMA_V4_ADDITIONS = `
CREATE TABLE compatibility (
  singleton     INTEGER PRIMARY KEY CHECK (singleton = 1),
  minimum_build INTEGER NOT NULL CHECK (minimum_build >= 1),
  recorded_at   TEXT    NOT NULL
) STRICT;
`;

/**
 * Schema v5 additions (VERM-146, ADR-0015 D13): the provenance of project
 * memberships an import's coordinated operation added. One row says that
 * operation `operation_id` added project `project_id` to workspace
 * `workspace_id`, in folder `folder_id`. A row is written only in the same
 * transaction as the membership it describes, never for a membership that
 * already existed, and never inferred (the v4 to v5 migration writes none).
 *
 * A row is bound to the tracker the membership belongs to: `tracker_kind`
 * and `tracker_server`, the workspace backend's identity as
 * shared/trackerIdentity.ts normalises it. The same project and folder IDs on
 * another tracker are another membership.
 *
 * The triggers keep the invariant on every write path, whatever wrote the
 * workspace row: a provenance row survives an update of its workspace only
 * while the stored document still holds the project exactly once, in the
 * recorded folder, and its backend's kind, server URL and site URL are
 * unchanged. Any other change (removed, moved, duplicated, removed and
 * re-added in a later write, the tracker changed, the workspace's ID changed
 * or the workspace deleted) deletes the row, and so does every insert of a
 * workspace row: a workspace written anew, including by INSERT OR REPLACE
 * (whose implicit delete fires no delete trigger), never inherits provenance.
 * An unrelated edit, such as a rename, keeps it. Without its row a
 * membership is not proven to be the operation's, so compensation leaves it
 * alone. Rows are checksummed like the journal; they are verified against
 * their operation, workspace, tracker and membership when read
 * (membershipProvenance.ts) and when salvaged.
 */
const PROVENANCE_PLACEMENT_UNCHANGED = (doc: string) => `(
      (SELECT count(*) FROM json_each(${doc}, '$.folders') AS f, json_each(f.value, '$.projectIds') AS p
        WHERE p.value = membership_provenance.project_id) = 1
      AND EXISTS (SELECT 1 FROM json_each(${doc}, '$.folders') AS f, json_each(f.value, '$.projectIds') AS p
        WHERE p.value = membership_provenance.project_id AND json_extract(f.value, '$.id') = membership_provenance.folder_id)
    )`;
const PROVENANCE_TRACKER_CHANGED = `(
      json_extract(NEW.document, '$.backend.kind') IS NOT json_extract(OLD.document, '$.backend.kind')
      OR json_extract(NEW.document, '$.backend.serverUrl') IS NOT json_extract(OLD.document, '$.backend.serverUrl')
      OR json_extract(NEW.document, '$.backend.siteUrl') IS NOT json_extract(OLD.document, '$.backend.siteUrl')
    )`;
export const STATE_SCHEMA_V5_ADDITIONS = `
CREATE TABLE membership_provenance (
  workspace_id TEXT NOT NULL CHECK (length(workspace_id) > 0),
  project_id   TEXT NOT NULL CHECK (length(project_id) > 0),
  folder_id    TEXT NOT NULL CHECK (length(folder_id) > 0),
  tracker_kind   TEXT NOT NULL CHECK (tracker_kind IN ('youtrack', 'jira')),
  tracker_server TEXT NOT NULL CHECK (length(tracker_server) > 0),
  operation_id TEXT NOT NULL REFERENCES operation (operation_id),
  recorded_at  TEXT NOT NULL,
  checksum     TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id)
) STRICT;

CREATE TRIGGER membership_provenance_on_workspace_insert AFTER INSERT ON workspace
BEGIN
  DELETE FROM membership_provenance WHERE workspace_id = NEW.id;
END;

CREATE TRIGGER membership_provenance_on_workspace_update AFTER UPDATE ON workspace
BEGIN
  DELETE FROM membership_provenance
   WHERE workspace_id = OLD.id AND (NEW.id IS NOT OLD.id OR ${PROVENANCE_TRACKER_CHANGED} OR NOT ${PROVENANCE_PLACEMENT_UNCHANGED('NEW.document')});
END;

CREATE TRIGGER membership_provenance_on_workspace_delete AFTER DELETE ON workspace
BEGIN
  DELETE FROM membership_provenance WHERE workspace_id = OLD.id;
END;
`;

/** The provenance triggers a v5 database must hold, by name, with the SQL this build created them with. */
export const PROVENANCE_TRIGGERS: ReadonlyMap<string, string> = new Map(
  [...STATE_SCHEMA_V5_ADDITIONS.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\nEND;/g)].map((m) => [m[1], m[0].slice(0, -1)]),
);

const sqlShape = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/**
 * What is wrong with a v5 (or later) database's provenance triggers: each one
 * missing, or present with different SQL. Without them a workspace write
 * could leave stale provenance standing, so a database with a problem here is
 * not opened, restored or used as a salvage target. Empty when they are all
 * present as created.
 */
export function provenanceTriggerProblems(db: DatabaseSync): string[] {
  const found = new Map(
    (db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as { name: string; sql: string | null }[]).map((r) => [r.name, r.sql ?? '']),
  );
  const problems: string[] = [];
  for (const [name, sql] of PROVENANCE_TRIGGERS) {
    const have = found.get(name);
    if (have === undefined) problems.push(`trigger ${name} is missing`);
    else if (sqlShape(have) !== sqlShape(sql)) problems.push(`trigger ${name} is not the one this version of Vermilian created`);
  }
  return problems;
}

export const DIAGNOSTIC_TABLES = ['run', 'finding', 'verification'] as const;
/** Machine-local workspace configuration (v3), parents first. */
export const WORKSPACE_TABLES = ['workspace', 'workspace_dismissal', 'quarantined_workspace'] as const;
export type WorkspaceTable = (typeof WORKSPACE_TABLES)[number];
export const COORDINATION_TABLES = ['operation_image', 'operation_backup', 'recovery_action', 'recovery_step'] as const;
/** Every checksummed table, parents first (salvage copies them in this order). */
export const PROVENANCE_TABLES = ['membership_provenance'] as const;
export const JOURNAL_TABLES = ['operation', 'operation_step', 'operation_event', 'workspace_lock', ...COORDINATION_TABLES, ...PROVENANCE_TABLES] as const;
export const JOURNAL_V1_TABLES = ['operation', 'operation_step', 'operation_event', 'workspace_lock'] as const;
export const STATE_V1_TABLES = ['installation', 'backup_meta', ...DIAGNOSTIC_TABLES, ...JOURNAL_V1_TABLES] as const;
export const STATE_V2_TABLES = [...STATE_V1_TABLES, ...COORDINATION_TABLES] as const;
export const STATE_V3_TABLES = [...STATE_V2_TABLES, ...WORKSPACE_TABLES] as const;
export const COMPATIBILITY_TABLES = ['compatibility'] as const;
export const STATE_V4_TABLES = [...STATE_V3_TABLES, ...COMPATIBILITY_TABLES] as const;
export const STATE_V5_TABLES = [...STATE_V4_TABLES, ...PROVENANCE_TABLES] as const;

/** The tables a database at `version` must hold. */
export function stateTablesFor(version: number): readonly string[] {
  return version <= 1 ? STATE_V1_TABLES : version === 2 ? STATE_V2_TABLES : version === 3 ? STATE_V3_TABLES : version === 4 ? STATE_V4_TABLES : STATE_V5_TABLES;
}

/**
 * Migrations from each older version to the next: `MIGRATIONS[n]` takes the
 * database from v`n` to v`n+1`, inside the migration transaction.
 */
export type StateMigration = (db: DatabaseSync) => void;
export const STATE_MIGRATIONS: Readonly<Record<number, StateMigration>> = {
  1: (db) => db.exec(STATE_SCHEMA_V2_ADDITIONS),
  2: (db) => db.exec(STATE_SCHEMA_V3_ADDITIONS),
  3: (db) => {
    db.exec(STATE_SCHEMA_V4_ADDITIONS);
    db.prepare('INSERT INTO compatibility (singleton, minimum_build, recorded_at) VALUES (1, ?, ?)').run(SCHEMA4_BASELINE_MINIMUM_BUILD, new Date().toISOString());
  },
  // No provenance is inferred: memberships that exist before v5 have no row,
  // so no earlier membership is ever attributed to an operation.
  4: (db) => db.exec(STATE_SCHEMA_V5_ADDITIONS),
};

// ─── Row checksums ──────────────────────────────────────────────────────────

const CHECKSUM_DOMAIN = 'vermilian-state/1';

/** The canonical, checksummed fields of each journal table, in order. */
export const CHECKSUM_FIELDS = {
  operation: [
    'operation_id',
    'installation_id',
    'kind',
    'owner',
    'workspace_id',
    'tracker_context',
    'intent',
    'base_state',
    'status',
    'unresolved_reason',
    'created_at',
    'updated_at',
    'compacted_at',
  ],
  operation_step: ['operation_id', 'step_no', 'description', 'status', 'outcome', 'updated_at'],
  operation_event: ['event_id', 'operation_id', 'at', 'from_status', 'to_status', 'note'],
  workspace_lock: ['workspace_id', 'operation_id', 'acquired_at'],
  operation_image: ['operation_id', 'step_no', 'store', 'workspace_id', 'item_key', 'before_value', 'before_sha256', 'after_value', 'after_sha256'],
  operation_backup: ['operation_id', 'store', 'name', 'sha256', 'recorded_at'],
  recovery_action: ['action_id', 'operation_id', 'kind', 'status', 'created_at', 'updated_at', 'note'],
  recovery_step: ['action_id', 'operation_id', 'step_no', 'status', 'updated_at'],
  membership_provenance: ['workspace_id', 'project_id', 'folder_id', 'tracker_kind', 'tracker_server', 'operation_id', 'recorded_at'],
} as const satisfies Record<(typeof JOURNAL_TABLES)[number], readonly string[]>;

export type JournalTable = keyof typeof CHECKSUM_FIELDS;
type Row = Record<string, unknown>;

/**
 * SHA-256 of a journal row's canonical fields: the table name and each field's
 * value in a fixed order, JSON-encoded so that NULL, numbers and strings can
 * never be confused. Every other column, the checksum included, is ignored.
 */
export function rowChecksum(table: JournalTable, row: Row): string {
  const values = CHECKSUM_FIELDS[table].map((field) => {
    const v = row[field];
    if (v === undefined || v === null) return null;
    return typeof v === 'bigint' ? Number(v) : v;
  });
  return createHash('sha256').update(`${CHECKSUM_DOMAIN}\0${table}\0${JSON.stringify(values)}`).digest('hex');
}

export interface ChecksumFailure {
  table: JournalTable;
  /** The row's key, for the report. */
  key: string;
}

function rowKey(table: JournalTable, row: Row): string {
  switch (table) {
    case 'operation':
      return String(row.operation_id);
    case 'operation_step':
      return `${String(row.operation_id)}#${String(row.step_no)}`;
    case 'operation_event':
      return `${String(row.operation_id)}@${String(row.event_id)}`;
    case 'workspace_lock':
      return String(row.workspace_id);
    case 'operation_image':
      return `${String(row.operation_id)}/${String(row.store)}/${String(row.workspace_id)}/${String(row.item_key)}`;
    case 'operation_backup':
      return `${String(row.operation_id)}/${String(row.store)}/${String(row.name)}`;
    case 'recovery_action':
      return String(row.action_id);
    case 'recovery_step':
      return `${String(row.action_id)}#${String(row.step_no)}`;
    case 'membership_provenance':
      return `${String(row.workspace_id)}/${String(row.project_id)}`;
  }
}

/**
 * The journal tables a database holds: all of them in a current database
 * (a missing one is caught by the schema check), fewer in an older one.
 */
export function presentJournalTables(db: DatabaseSync): JournalTable[] {
  const names = new Set(
    (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
  );
  return JOURNAL_TABLES.filter((t) => names.has(t));
}

/** Every journal row whose stored checksum does not match its fields. Throws if a table cannot be read. */
export function verifyJournalChecksums(db: DatabaseSync, tables: readonly JournalTable[] = presentJournalTables(db)): ChecksumFailure[] {
  const failures: ChecksumFailure[] = [];
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Row>) {
      if (row.checksum !== rowChecksum(table, row)) failures.push({ table, key: rowKey(table, row) });
    }
  }
  return failures;
}

// ─── Journal row primitives (VERM-176 builds the protocol on these) ─────────

export interface OperationRow {
  operation_id: string;
  installation_id: string;
  kind: string;
  owner: OperationOwner;
  workspace_id: string | null;
  tracker_context: string | null;
  intent: string | null;
  base_state: string | null;
  status: OperationStatus;
  unresolved_reason: UnresolvedReason | null;
  created_at: string;
  updated_at: string;
  compacted_at: string | null;
}

export interface StepRow {
  operation_id: string;
  step_no: number;
  description: string;
  status: StepStatus;
  outcome: string | null;
  updated_at: string;
}

export interface EventRow {
  event_id: number;
  operation_id: string;
  at: string;
  from_status: string | null;
  to_status: string;
  note: string | null;
}

export interface LockRow {
  workspace_id: string;
  operation_id: string;
  acquired_at: string;
}

function upsert(db: DatabaseSync, table: JournalTable, row: Row): void {
  const fields = [...CHECKSUM_FIELDS[table], 'checksum'];
  const values = { ...row, checksum: rowChecksum(table, row) } as Row;
  db.prepare(`INSERT OR REPLACE INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`).run(
    ...fields.map((f) => (values[f] ?? null) as string | number | null),
  );
}

/** Inserts or replaces an operation row with its checksum. */
export function writeOperationRow(db: DatabaseSync, row: OperationRow): void {
  upsert(db, 'operation', row as unknown as Row);
}

/** Inserts or replaces a step row with its checksum. */
export function writeStepRow(db: DatabaseSync, row: StepRow): void {
  upsert(db, 'operation_step', row as unknown as Row);
}

/** Appends an event row with its checksum; returns its event_id. */
export function appendEventRow(db: DatabaseSync, row: Omit<EventRow, 'event_id'>): number {
  const next = db.prepare('SELECT coalesce(max(event_id), 0) + 1 AS n FROM operation_event').get() as { n: number };
  const event: EventRow = { ...row, event_id: Number(next.n) };
  upsert(db, 'operation_event', event as unknown as Row);
  return event.event_id;
}

/** Records that `operation_id` holds `workspace_id`. Throws if another operation holds it. */
export function writeLockRow(db: DatabaseSync, row: LockRow): void {
  const held = db.prepare('SELECT operation_id FROM workspace_lock WHERE workspace_id = ?').get(row.workspace_id) as
    | { operation_id: string }
    | undefined;
  if (held && held.operation_id !== row.operation_id) {
    throw new Error(`Workspace ${row.workspace_id} is held by operation ${held.operation_id}`);
  }
  upsert(db, 'workspace_lock', row as unknown as Row);
}

export function deleteLockRow(db: DatabaseSync, workspaceId: string): void {
  db.prepare('DELETE FROM workspace_lock WHERE workspace_id = ?').run(workspaceId);
}

/** Reads one operation with its steps and events, each verified; throws on a checksum failure. */
/** A journal record in the live database failed its checksum after start-up. */
export class JournalDamageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JournalDamageError';
  }
}

export function readOperation(
  db: DatabaseSync,
  operationId: string,
): { operation: OperationRow; steps: StepRow[]; events: EventRow[]; checksums: string[] } | null {
  const op = db.prepare('SELECT * FROM operation WHERE operation_id = ?').get(operationId) as Row | undefined;
  if (!op) return null;
  const steps = db.prepare('SELECT * FROM operation_step WHERE operation_id = ? ORDER BY step_no').all(operationId) as Row[];
  const events = db.prepare('SELECT * FROM operation_event WHERE operation_id = ? ORDER BY event_id').all(operationId) as Row[];
  const checksums: string[] = [];
  const check = (table: JournalTable, row: Row) => {
    if (row.checksum !== rowChecksum(table, row)) {
      throw new JournalDamageError(`${table} row ${rowKey(table, row)} fails its checksum`);
    }
    checksums.push(String(row.checksum));
  };
  check('operation', op);
  for (const s of steps) check('operation_step', s);
  for (const e of events) check('operation_event', e);
  return {
    operation: op as unknown as OperationRow,
    steps: steps as unknown as StepRow[],
    events: events as unknown as EventRow[],
    checksums,
  };
}

/** Operations not yet final, oldest first (checksums are not verified here). */
export function unfinishedOperations(db: DatabaseSync): OperationRow[] {
  return db
    .prepare(`SELECT * FROM operation WHERE status IN (${list(UNFINISHED_STATUSES)}) ORDER BY created_at, operation_id`)
    .all() as unknown as OperationRow[];
}

/**
 * Moves an operation to `to`, recording the transition as an event, both
 * with their checksums. The caller runs it inside a transaction.
 */
export function transitionOperation(
  db: DatabaseSync,
  operationId: string,
  to: OperationStatus,
  at: string,
  note: string | null,
  reason: UnresolvedReason | null = null,
): void {
  const current = readOperation(db, operationId);
  if (!current) throw new Error(`No operation ${operationId}`);
  const from = current.operation.status;
  writeOperationRow(db, { ...current.operation, status: to, unresolved_reason: to === 'unresolved' ? reason : null, updated_at: at });
  appendEventRow(db, { operation_id: operationId, at, from_status: from, to_status: to, note });
}

// ─── Installation ID ────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class InstallationIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallationIdError';
  }
}

/**
 * This installation's ID from `vermilian-installation.json`, creating the file
 * the first time. An existing file that cannot be read or holds no valid ID is
 * an error, never replaced: replacing it would make this computer's own
 * operations look like another installation's.
 */
export function readOrCreateInstallationId(dataDir: string, now: () => Date = () => new Date()): string {
  const file = join(dataDir, INSTALLATION_FILENAME);
  if (!existsSync(file)) {
    const id = randomUUID();
    writeFileAtomicSync(file, `${JSON.stringify({ installationId: id, createdAt: now().toISOString() }, null, 2)}\n`, {
      exclusive: true,
    });
    // Exclusive: if another writer won, use its ID.
    return readOrCreateInstallationId(dataDir, now);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new InstallationIdError(`The installation ID file cannot be read: ${(err as Error).message}`);
  }
  const id = (parsed as { installationId?: unknown } | null)?.installationId;
  if (typeof id !== 'string' || !UUID.test(id)) {
    throw new InstallationIdError('The installation ID file holds no valid installation ID');
  }
  return id;
}

// ─── Opening ────────────────────────────────────────────────────────────────

export type StateDamageCause =
  | 'not-a-database'
  | 'foreign-database'
  | 'incomplete-schema'
  | 'integrity'
  | 'journal-tables'
  | 'journal-checksums'
  | 'empty-after-initialization'
  // A v4 or later database whose required minimum-build record cannot be read (VERM-249).
  | 'minimum-build-unknown'
  | 'open-failed';

export type StateUnavailableCause =
  | 'newer-schema'
  // A recorded minimum build above this build's DATA_BUILD (VERM-249, R1).
  | 'newer-build'
  | 'missing-with-backups'
  | 'missing-after-initialization'
  | 'initialization-unknown'
  | 'installation-id'
  | 'migration-backup-failed'
  // macOS: durable commits (fullfsync) could not be established (VERM-265).
  | 'durability-settings';

export type StateOpenResult =
  | {
      kind: 'ready';
      db: DatabaseSync;
      installationId: string;
      created: boolean;
      /** Set when the database was written by another installation; its unfinished operations were quarantined. */
      foreignInstallation?: { source: string; quarantined: string[] };
      /** Set when the database was migrated; the verified pre-migration copy. */
      migratedFrom?: { version: number; backupPath: string };
    }
  | {
      kind: 'damaged';
      cause: StateDamageCause;
      detail: string;
      /** Where the damaged file and its side files were copied. */
      preservedDir: string;
      installationId: string | null;
    }
  | {
      /** Refused without being damaged: nothing was copied and nothing changed. */
      kind: 'unavailable';
      cause: StateUnavailableCause;
      detail: string;
      installationId: string | null;
    };

export interface OpenStateDbOptions {
  now?: () => Date;
  /** This build's DATA_BUILD (tests only; default the shared constant). */
  dataBuild?: number;
  /** Migrations to use instead of STATE_MIGRATIONS (tests). */
  migrations?: Readonly<Record<number, StateMigration>>;
  /** The schema version this build writes (tests, with `migrations`). */
  currentVersion?: number;
  /**
   * Writes and durably publishes the verified pre-migration copy, returning its
   * path. Supplied by stateBackup.ts; a failure leaves the file unmigrated.
   */
  preMigrationBackup?: (db: DatabaseSync, fromVersion: number) => string;
  /** Selects the durability settings (VERM-265); default process.platform. */
  platform?: NodeJS.Platform;
  /** Establishes the durability settings on a writable connection. Replaceable for tests only. */
  durability?: (db: DatabaseSync) => void;
}

export function statePaths(dataDir: string) {
  return {
    db: join(dataDir, STATE_DB_FILENAME),
    backups: join(dataDir, STATE_BACKUP_DIRNAME),
    damaged: join(dataDir, STATE_DAMAGED_DIRNAME),
    initialized: join(dataDir, STATE_INITIALIZED_FILENAME),
  };
}

/**
 * Applies the durability settings every connection to the live database uses.
 * On macOS, fullfsync and checkpoint_fullfsync are set at open by
 * applyDurabilitySettings (sqliteDurability.ts) and verified again here.
 */
export function applyConnectionSettings(db: DatabaseSync, platform: NodeJS.Platform = process.platform): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  verifyDurabilitySettings(db, platform);
}

class Damaged extends Error {
  constructor(
    readonly cause: StateDamageCause,
    message: string,
  ) {
    super(message);
  }
}

class Unavailable extends Error {
  constructor(
    readonly cause: 'newer-schema' | 'newer-build' | 'migration-backup-failed' | 'durability-settings',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Whether published backups exist. False only for a directory that does not
 * exist or was read and holds none; any other error is thrown, because a
 * directory that cannot be inspected is no evidence that nothing was ever
 * backed up, so it must never authorize a first initialization.
 */
function hasPublishedBackups(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return names.some((name) => name.endsWith('.sqlite') && !name.startsWith('.'));
}

function fileExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Records, durably and once, that the state database has been created and committed. */
export function recordInitialized(path: string, installationId: string, now: Date): void {
  writeFileAtomicSync(path, `${JSON.stringify({ installationId, initializedAt: now.toISOString() }, null, 2)}\n`, { exclusive: true });
}

/**
 * True when the file at `path` is a Vermilian state database of a newer schema
 * than `currentVersion`: incompatible, not damaged, and never to be replaced or
 * changed. Read from the raw header and, when a WAL is present, through
 * SQLite (which also sees a header page still in the WAL); either is enough.
 */
export function isNewerStateDatabase(path: string, currentVersion = STATE_SCHEMA_VERSION): boolean {
  try {
    const fd = openSync(path, 'r');
    try {
      const header = Buffer.alloc(100);
      if (readSync(fd, header, 0, 100, 0) === 100 && header.readUInt32BE(68) === STATE_APPLICATION_ID && header.readUInt32BE(60) > currentVersion) {
        return true;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    /* unreadable raw header: SQLite may still read it */
  }
  // Only a non-empty WAL can hold a newer header page. Without one the raw
  // header is authoritative, and SQLite is not used: even a read-only
  // connection would create -wal and -shm files beside the database.
  try {
    if (statSync(`${path}-wal`).size === 0) return false;
  } catch {
    return false;
  }
  // Read from a private copy (VERM-249): even a read-only connection to the
  // file itself would create a -shm beside it.
  try {
    return withPrivateCopy(path, (db) => classifyHeader(db, STATE_APPLICATION_ID, currentVersion).kind === 'newer');
  } catch {
    return false;
  }
}

/**
 * Runs `read` on a private copy of the database at `path` and its persistent
 * side files (-wal, -journal), so what an uncheckpointed WAL holds counts and
 * nothing beside the database is opened, checkpointed, created or changed. A
 * transient -shm is never copied: SQLite rebuilds it from the WAL. The copy is
 * discarded.
 */
export function withPrivateCopy<T>(path: string, read: (db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'vermilian-state-copy-'));
  let db: DatabaseSync | null = null;
  try {
    const copy = join(dir, 'state.sqlite');
    copyFileSync(path, copy);
    for (const suffix of ['-wal', '-journal']) {
      if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
    }
    db = new DatabaseSync(copy);
    return read(db);
  } finally {
    try {
      db?.close();
    } catch {
      /* the copy is discarded */
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Checks the database's integrity: the header, quick_check, the journal
 * tables and every journal row's checksum. Returns the header when the file
 * is usable; throws Damaged or Unavailable when it is not.
 */
function inspect(db: DatabaseSync, currentVersion: number): StoreHeader {
  let header: StoreHeader;
  try {
    header = classifyHeader(db, STATE_APPLICATION_ID, currentVersion);
  } catch (err) {
    if (isNotADatabaseError(err)) throw new Damaged('not-a-database', 'The file is not an SQLite database');
    if (isCorruptionError(err)) throw new Damaged('integrity', (err as Error).message);
    throw err;
  }
  if (header.kind === 'foreign') throw new Damaged('foreign-database', 'The file is not a Vermilian state database');
  if (header.kind === 'newer') {
    throw new Unavailable(
      'newer-schema',
      `The state database is schema v${header.version}, newer than this version of Vermilian supports (v${currentVersion})`,
    );
  }
  if (header.kind === 'unversioned') throw new Damaged('incomplete-schema', 'The state database has no schema version');
  if (header.kind === 'empty') return header;
  const integrity = checkIntegrity(db, 'quick');
  if (!integrity.ok) throw new Damaged('integrity', `quick_check failed: ${integrity.messages.slice(0, 3).join('; ')}`);
  const missing = missingTables(db, stateTablesFor(header.version));
  if (missing.length > 0) {
    const cause = missing.some((t) => (JOURNAL_TABLES as readonly string[]).includes(t)) ? 'journal-tables' : 'incomplete-schema';
    throw new Damaged(cause, `The state database is missing ${missing.join(', ')}`);
  }
  if (header.version >= 5) {
    const triggers = provenanceTriggerProblems(db);
    if (triggers.length > 0) throw new Damaged('incomplete-schema', `The state database's membership provenance cannot be trusted: ${triggers.join('; ')}`);
  }

  let failures: ChecksumFailure[];
  try {
    failures = verifyJournalChecksums(db);
  } catch (err) {
    throw new Damaged('journal-tables', `The journal tables cannot be read: ${(err as Error).message}`);
  }
  if (failures.length > 0) {
    const shown = failures.slice(0, 3).map((f) => `${f.table} ${f.key}`).join(', ');
    throw new Damaged('journal-checksums', `${failures.length} journal row(s) fail their checksum: ${shown}`);
  }
  return header;
}

/**
 * Opens the state database in `dataDir`:
 *   - a missing file is created with schema v1 and this installation's ID,
 *     unless published backups exist (then the database was lost, and
 *     creating a new one is Kevin's decision: unavailable);
 *   - an older schema is migrated under BEGIN IMMEDIATE after a verified,
 *     published pre-migration backup; if that backup fails, unmigrated;
 *   - a newer schema is refused untouched;
 *   - a damaged file is preserved in `state-damaged/<UTC>/` and left in place;
 *   - a database written by another installation has its unfinished
 *     operations quarantined, never replayed.
 */
export function openStateDb(dataDir: string, options: OpenStateDbOptions = {}): StateOpenResult {
  const now = options.now ?? (() => new Date());
  const currentVersion = options.currentVersion ?? STATE_SCHEMA_VERSION;
  const migrations = options.migrations ?? STATE_MIGRATIONS;
  const platform = options.platform ?? process.platform;
  const durability = options.durability ?? ((d: DatabaseSync) => applyDurabilitySettings(d, platform));
  const paths = statePaths(dataDir);

  let installationId: string;
  try {
    installationId = readOrCreateInstallationId(dataDir, now);
  } catch (err) {
    return { kind: 'unavailable', cause: 'installation-id', detail: (err as Error).message, installationId: null };
  }

  // First initialization or lost data? A database that was ever created and
  // committed left the initialization record; without it, an absent or empty
  // file is a first start (or a first start that was interrupted, which
  // established nothing). Anything that cannot be established fails closed.
  let initialized: boolean;
  let size: number | null;
  try {
    initialized = fileExists(paths.initialized);
    size = fileExists(paths.db) ? statSync(paths.db).size : null;
  } catch (err) {
    return {
      kind: 'unavailable',
      cause: 'initialization-unknown',
      detail: `Whether the state database was ever created cannot be established: ${(err as Error).message}`,
      installationId,
    };
  }
  const existed = size !== null && size > 0;
  if (!existed && initialized) {
    if (size === 0) {
      // Created and committed once, now empty: lost data. Preserve it, with any side files.
      const preservedDir = preserveOnce(paths.db, paths.damaged, now());
      return {
        kind: 'damaged',
        cause: 'empty-after-initialization',
        detail: 'The state database is empty, though it was created and used before; it is not recreated',
        preservedDir,
        installationId,
      };
    }
    return {
      kind: 'unavailable',
      cause: 'missing-after-initialization',
      detail: 'The state database is missing, though it was created and used before; restoring or starting a new one is your decision',
      installationId,
    };
  }
  let backupsExist = false;
  if (!existed) {
    try {
      backupsExist = hasPublishedBackups(paths.backups);
    } catch (err) {
      return {
        kind: 'unavailable',
        cause: 'initialization-unknown',
        detail: `Whether backups of the state database exist cannot be established, so it is not created: ${(err as Error).message}`,
        installationId,
      };
    }
  }
  if (backupsExist) {
    return {
      kind: 'unavailable',
      cause: 'missing-with-backups',
      detail: 'The state database is missing but backups of it exist; restoring or starting a new one is your decision',
      installationId,
    };
  }

  let db: DatabaseSync | null = null;
  const preserve = (cause: StateDamageCause, detail: string): StateOpenResult => {
    db?.close();
    db = null;
    const preserved = preserveOnce(paths.db, paths.damaged, now());
    return { kind: 'damaged', cause, detail, preservedDir: preserved, installationId };
  };

  // A newer version's database is recognized read-only, before any read-write
  // connection: closing one could checkpoint its WAL into the file.
  if (existed && isNewerStateDatabase(paths.db, currentVersion)) {
    return {
      kind: 'unavailable',
      cause: 'newer-schema',
      detail: `The state database was written by a newer version of Vermilian than this one (schema v${currentVersion}); it is left untouched`,
      installationId,
    };
  }

  // Minimum build (VERM-249, R1), also before any read-write connection, and
  // read from a copy so a record held only in the WAL counts. An
  // incompatible database is refused untouched; a v4 or later database whose
  // required record cannot be read is preserved (a copy) and refused, never
  // opened for writing. One whose schema cannot be read at all goes on to the
  // damage checks below, as before.
  if (existed) {
    const compat = minimumBuildCompatibility(paths.db, options.dataBuild ?? DATA_BUILD);
    if (compat.kind === 'incompatible') {
      return { kind: 'unavailable', cause: 'newer-build', detail: newerBuildDetail(compat.minimum, options.dataBuild ?? DATA_BUILD), installationId };
    }
    if (compat.kind === 'unknown' && compat.version !== null && compat.version >= 4 && compat.version <= currentVersion) {
      const preservedDir = preserveOnce(paths.db, paths.damaged, now());
      if (compat.corrupt) return { kind: 'damaged', cause: 'integrity', detail: compat.corrupt, preservedDir, installationId };
      return {
        kind: 'damaged',
        cause: 'minimum-build-unknown',
        detail: `The state database's minimum build cannot be established (${compat.reason}), so whether this version may open it is unknown; it is left untouched`,
        preservedDir,
        installationId,
      };
    }
  }

  try {
    db = new DatabaseSync(paths.db);
    let header = inspect(db, currentVersion);
    // After the read-only header check (so a damaged file is still classified
    // and preserved) and before anything is written, migration and creation
    // included (VERM-265).
    try {
      durability(db);
    } catch (err) {
      throw new Unavailable('durability-settings', `The state database was not opened: ${(err as Error).message}`);
    }
    let migratedFrom: { version: number; backupPath: string } | undefined;
    if (header.kind === 'older') {
      let backupPath: string;
      try {
        if (!options.preMigrationBackup) throw new Error('no pre-migration backup writer');
        backupPath = options.preMigrationBackup(db, header.version);
      } catch (err) {
        throw new Unavailable(
          'migration-backup-failed',
          `The pre-migration backup could not be written, so the state database was left at schema v${header.version}: ${(err as Error).message}`,
        );
      }
      migratedFrom = { version: header.version, backupPath };
    }
    if (header.kind !== 'current') {
      inImmediateTransaction(db, () => {
        const locked = inspect(db as DatabaseSync, currentVersion);
        if (locked.kind === 'empty') {
          createSchema(db as DatabaseSync, installationId, now(), migrations, currentVersion);
        } else if (locked.kind === 'older') {
          for (let v = locked.version; v < currentVersion; v++) {
            const step = migrations[v];
            if (!step) throw new Error(`No migration from state schema v${v}`);
            step(db as DatabaseSync);
          }
        }
        if (locked.kind === 'older') (db as DatabaseSync).exec(`PRAGMA user_version = ${currentVersion}`);
      });
      header = { kind: 'current', version: currentVersion };
    }
    try {
      applyConnectionSettings(db, platform);
    } catch (err) {
      if (!(err instanceof DurabilitySettingsError)) throw err;
      throw new Unavailable('durability-settings', `The state database was not opened: ${err.message}`);
    }
    const foreignInstallation = quarantineForeign(db, installationId, now);
    if (!initialized) recordInitialized(paths.initialized, installationId, now());
    const result: StateOpenResult = { kind: 'ready', db, installationId, created: !existed };
    if (foreignInstallation) result.foreignInstallation = foreignInstallation;
    if (migratedFrom) result.migratedFrom = migratedFrom;
    return result;
  } catch (err) {
    if (err instanceof Damaged) return preserve(err.cause, err.message);
    if (err instanceof Unavailable) {
      db?.close();
      return { kind: 'unavailable', cause: err.cause, detail: err.message, installationId };
    }
    if (isNotADatabaseError(err)) return preserve('not-a-database', 'The file is not an SQLite database');
    if (isCorruptionError(err)) return preserve('integrity', (err as Error).message);
    if (!existed && !initialized) {
      // Nothing of the user's is at risk: a new file that could not be set up.
      db?.close();
      throw err;
    }
    return preserve('open-failed', (err as Error).message);
  }
}

/**
 * Creates the current schema in an empty database, stamped with this
 * installation's ID. The caller runs it inside a transaction.
 */
export function createSchema(
  db: DatabaseSync,
  installationId: string,
  now: Date,
  migrations: Readonly<Record<number, StateMigration>> = STATE_MIGRATIONS,
  currentVersion: number = STATE_SCHEMA_VERSION,
): void {
  db.exec(STATE_SCHEMA_V1);
  db.exec(`PRAGMA application_id = ${STATE_APPLICATION_ID}`);
  db.prepare('INSERT INTO installation (singleton, installation_id, created_at) VALUES (1, ?, ?)').run(installationId, now.toISOString());
  // The v1 DDL, then every migration up to the version being created.
  for (let v = 1; v < currentVersion; v++) {
    const step = migrations[v];
    if (!step) throw new Error(`No migration from state schema v${v}`);
    step(db);
  }
  db.exec(`PRAGMA user_version = ${currentVersion}`);
}

/**
 * The minimum build recorded in a database at `version`: null for a schema
 * before v4, which predates the record. From v4 the row is required: a
 * missing, invalid or unreadable one throws, and is never taken for none.
 */
export function readMinimumBuild(db: DatabaseSync, version: number = STATE_SCHEMA_VERSION): number | null {
  if (version < 4) return null;
  const row = db.prepare('SELECT minimum_build FROM compatibility WHERE singleton = 1').get() as { minimum_build: unknown } | undefined;
  if (!row) throw new Error('The required minimum-build record is missing');
  const n = typeof row.minimum_build === 'bigint' ? Number(row.minimum_build) : row.minimum_build;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new Error('The recorded minimum build is not valid');
  return n;
}

/** A database's minimum-build compatibility with a build, established without touching it. */
export type MinimumBuildCompatibility =
  /** `minimum` null: a schema before v4, which predates the record. */
  | { kind: 'compatible'; version: number; minimum: number | null }
  | { kind: 'incompatible'; version: number; minimum: number }
  /**
   * `version` null: not even the schema version could be read. `corrupt`:
   * the copy failed quick_check, so the file is damaged, not merely missing
   * its record.
   */
  | { kind: 'unknown'; version: number | null; reason: string; corrupt?: string };

/**
 * The minimum-build compatibility of the database at `dbPath` with
 * `dataBuild`, read from a private copy of the file and its persistent side
 * files (-wal, -journal), so a record present only in an uncheckpointed WAL
 * counts, and nothing beside the database is opened, checkpointed, created or
 * changed. A transient -shm is not copied: SQLite rebuilds it from the WAL.
 */
export function minimumBuildCompatibility(dbPath: string, dataBuild: number = DATA_BUILD): MinimumBuildCompatibility {
  try {
    return withPrivateCopy(dbPath, (db): MinimumBuildCompatibility => {
      let version: number;
      try {
        const appId = pragmaNumber(db, 'application_id');
        version = pragmaNumber(db, 'user_version');
        if (appId !== STATE_APPLICATION_ID) return { kind: 'unknown', version: null, reason: 'The file is not a Vermilian state database' };
      } catch (err) {
        return { kind: 'unknown', version: null, reason: `The schema version cannot be read: ${(err as Error).message}` };
      }
      try {
        const minimum = readMinimumBuild(db, version);
        if (minimum !== null && minimum > dataBuild) return { kind: 'incompatible', version, minimum };
        return { kind: 'compatible', version, minimum };
      } catch (err) {
        let corrupt: string | undefined;
        try {
          const integrity = checkIntegrity(db, 'quick');
          if (!integrity.ok) corrupt = `quick_check failed: ${integrity.messages.slice(0, 3).join('; ')}`;
        } catch (e) {
          corrupt = (e as Error).message;
        }
        return { kind: 'unknown', version, reason: (err as Error).message, ...(corrupt ? { corrupt } : {}) };
      }
    });
  } catch (err) {
    return { kind: 'unknown', version: null, reason: `The database cannot be read: ${(err as Error).message}` };
  }
}

function pragmaNumber(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number | bigint>;
  return Number(row[name]);
}

/** The refusal text for a database recorded for a newer build. */
export function newerBuildDetail(minimum: number, dataBuild: number = DATA_BUILD): string {
  return `The state database needs a newer version of Vermilian (minimum build ${minimum}; this version is build ${dataBuild}); it is left untouched`;
}

/**
 * Records `build` as the database's minimum build, inside the caller's
 * transaction. Only ever raises it: a lower value leaves the record as it is.
 */
export function recordMinimumBuildIn(db: DatabaseSync, build: number, at: Date): number {
  if (!Number.isSafeInteger(build) || build < 1) throw new Error(`Not a valid minimum build: ${build}`);
  const current = readMinimumBuild(db);
  if (current !== null && current >= build) return current;
  db.prepare(
    'INSERT INTO compatibility (singleton, minimum_build, recorded_at) VALUES (1, ?, ?) ON CONFLICT (singleton) DO UPDATE SET minimum_build = excluded.minimum_build, recorded_at = excluded.recorded_at',
  ).run(build, at.toISOString());
  return build;
}

/**
 * A database written by another installation (copied or restored from
 * another computer): every unfinished operation it holds becomes
 * `quarantined`, recorded with an event, and the database then belongs to
 * this installation. Returns undefined when it is this installation's own.
 */
export function quarantineForeign(
  db: DatabaseSync,
  installationId: string,
  now: () => Date,
): { source: string; quarantined: string[] } | undefined {
  const row = db.prepare('SELECT installation_id FROM installation WHERE singleton = 1').get() as
    | { installation_id: string }
    | undefined;
  if (row && row.installation_id === installationId) return undefined;
  const source = row?.installation_id ?? 'unknown';
  const quarantined: string[] = [];
  inImmediateTransaction(db, () => {
    const at = now().toISOString();
    for (const op of unfinishedOperations(db)) {
      if (op.installation_id === installationId) continue;
      transitionOperation(db, op.operation_id, 'quarantined', at, `written by installation ${op.installation_id}; never replayed`);
      quarantined.push(op.operation_id);
    }
    db.prepare('INSERT OR REPLACE INTO installation (singleton, installation_id, created_at) VALUES (1, ?, ?)').run(installationId, at);
  });
  return { source, quarantined };
}

/**
 * Preserves a damaged (or otherwise unusable) database once: if the newest
 * preservation already holds byte-identical copies of every file, it is
 * reused, so a damaged database left in place is not copied again at every
 * start. Returns the preservation directory.
 */
export function preserveOnce(dbPath: string, root: string, now: Date): string {
  const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const base = dbPath.split(/[\\/]/).pop() as string;
  const current = ['', '-wal', '-shm', '-journal']
    .filter((s) => existsSync(dbPath + s))
    .map((s) => `${base}${s}:${digest(dbPath + s)}`)
    .sort()
    .join('\n');
  try {
    const dirs = readdirSync(root).sort();
    const newest = dirs[dirs.length - 1];
    if (newest) {
      const dir = join(root, newest);
      const held = readdirSync(dir)
        .map((name) => `${name}:${digest(join(dir, name))}`)
        .sort()
        .join('\n');
      if (held === current) return dir;
    }
  } catch {
    /* no earlier preservation */
  }
  return preserveDamagedDatabase(dbPath, root, now).dir;
}

// ─── Fail closed: local Runway edits (ADR-0014 §5) ──────────────────────────

export type RunwayEditDecision = { ok: true } | { ok: false; reason: string };

/**
 * A workspace's lock as the journal can establish it (VERM-176). `unknown`
 * is reported whenever the lock or operation records cannot be read or
 * verified, and is never to be treated as unlocked: callers treat it as
 * locked (ADR-0014 §5).
 */
export type WorkspaceLockState =
  | { state: 'unlocked' }
  | { state: 'locked'; operationId: string; reason: string }
  | { state: 'unknown'; reason: string };

/**
 * The lock state of `workspaceId` (or of any workspace, when undefined),
 * decided from the lock table alone. It relies on the invariant that every
 * unfinished coordinated operation holds the lock of each workspace it
 * affects, so a damaged journal does not make the decision unreliable as long
 * as the lock table itself is intact:
 *   - the lock table must be readable and every lock row must pass its
 *     checksum; otherwise every workspace is `unknown` (an unreadable lock
 *     counts as held, and a damaged one cannot be told apart);
 *   - an unfinished operation whose lock is missing, or an operation record
 *     that fails its checksum (it may be unfinished), is `locked`;
 *   - a held lock on the workspace is `locked`.
 * `lockDb` is a connection whose file passed quick_check; with none, the
 * caller reports `unknown`.
 */
export function workspaceLockState(lockDb: DatabaseSync, workspaceId: string | undefined): WorkspaceLockState {
  let rows: Row[];
  try {
    rows = lockDb.prepare('SELECT * FROM workspace_lock').all() as Row[];
  } catch {
    return { state: 'unknown', reason: 'The workspace locks cannot be read, so every workspace counts as locked' };
  }
  for (const row of rows) {
    if (row.checksum !== rowChecksum('workspace_lock', row)) {
      return { state: 'unknown', reason: 'A workspace lock record is damaged, so every workspace counts as locked' };
    }
  }
  // A lock that is missing cannot authorize anything either: every unfinished
  // operation must hold its workspace's lock, and an operation record that
  // fails its checksum may be unfinished. Their workspaces count as locked.
  let ops: Row[];
  try {
    ops = lockDb.prepare('SELECT * FROM operation WHERE workspace_id IS NOT NULL').all() as Row[];
  } catch {
    return { state: 'unknown', reason: 'The operation records cannot be read, so every workspace counts as locked' };
  }
  const locked = new Set(rows.map((r) => String(r.workspace_id)));
  const unlockedOps = ops.filter(
    (op) =>
      !locked.has(String(op.workspace_id)) &&
      ((UNFINISHED_STATUSES as readonly unknown[]).includes(op.status) || op.checksum !== rowChecksum('operation', op)),
  );
  const missing = unlockedOps.filter((op) => workspaceId === undefined || op.workspace_id === workspaceId);
  if (missing.length > 0) {
    return {
      state: 'locked',
      operationId: String(missing[0].operation_id),
      reason: `This workspace's lock is missing or cannot be verified for operation ${String(missing[0].operation_id)}, so it counts as locked`,
    };
  }
  const held = rows.filter((r) => workspaceId === undefined || r.workspace_id === workspaceId);
  if (held.length > 0) {
    return {
      state: 'locked',
      operationId: String(held[0].operation_id),
      reason:
        workspaceId === undefined
          ? 'A workspace is locked by an unfinished operation'
          : `This workspace is locked by an unfinished operation (${String(held[0].operation_id)})`,
    };
  }
  return { state: 'unlocked' };
}

/**
 * Whether an ordinary local Runway edit of `workspaceId` (or of every
 * workspace, when undefined) may go ahead: only when the workspace is known
 * to be unlocked (workspaceLockState).
 */
export function runwayEditDecision(lockDb: DatabaseSync, workspaceId: string | undefined): RunwayEditDecision {
  const s = workspaceLockState(lockDb, workspaceId);
  return s.state === 'unlocked' ? { ok: true } : { ok: false, reason: s.reason };
}
