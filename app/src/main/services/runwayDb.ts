// Runway metadata database, schema v2 (ADR-0011 §6, ADR-0012).
//
// Jira-backed workspaces keep their Priority Desk ("Project Runway") metadata
// in a local SQLite file, because Jira has no place for Vermilian's Focus,
// Focus rank, Why now or "Not this week" dismissals. YouTrack workspaces are
// unaffected: their metadata stays in YouTrack custom fields (ADR-0007).
//
// Rules this schema enforces:
//   - every row is keyed by stable workspace ID AND provider-qualified issue
//     ID (`jira:DEMO-123`, see shared/tracker.ts), so the same key in two
//     workspaces never shares data;
//   - at most one issue per rank per workspace (partial unique index);
//   - ranks are 1–3 and imply Focus; clearing Focus keeps Why now (ADR-0007);
//   - it holds Vermilian's own metadata only — never issue titles,
//     descriptions or comments, which are always fetched live from Jira;
//   - PRAGMA application_id identifies the file as a Vermilian Runway
//     database, and PRAGMA user_version records the schema version.
//
// Schema v2 (VERM-78) adds `runway_item`, the Workspace Runway order: one row
// per ticket, section or note, numbered 1..N per workspace. It is additive —
// `runway_entry` and `dismissal` are unchanged — and unlike the Desk it holds
// YouTrack (`yt:`) as well as Jira (`jira:`) tickets. A v1 file is migrated on
// first open, after a verified copy of it is written to `runway-backups`; if
// that copy cannot be written the file is left at v1, untouched.
//
// Schema v3 (VERM-244, ADR-0015 D13 and R-a) adds `operation_step_marker`:
// a coordinated local operation's Runway step writes its rows and a marker
// in one Runway transaction, so the marker proves the step applied. Raising
// user_version to 3 also makes every older build refuse the file
// (`newer-schema`) instead of writing rows the journal does not know about.
// v1 and v2 files are migrated on first open after a verified pre-migration
// copy, exactly as v1 was migrated to v2.
//
// Uses Node's built-in `node:sqlite` (verified in the packaged app on every
// release platform by .github/workflows/sqlite-packaged-check.yml). No
// Electron import, so it runs under vitest; callers pass the file path.
//
// The header, migration and verified-copy mechanics are the shared SQLite
// store utilities (sqliteStore.ts, VERM-173); this file keeps the Runway's
// schema, file names, error codes and messages.

import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseIssueId, type NamespacedIssueId } from '../../shared/tracker';
import { applyDurabilitySettings } from './sqliteDurability';
import {
  classifyHeader,
  inImmediateTransaction,
  isNotADatabaseError,
  missingTables,
  verifyCopyAgainstLive,
  writeVerifiedCopy,
} from './sqliteStore';

/** File name inside Vermilian's user-data directory. */
export const RUNWAY_DB_FILENAME = 'runway-metadata.sqlite';

/** PRAGMA application_id for a Vermilian Runway database: ASCII "VRML". */
export const RUNWAY_APPLICATION_ID = 0x5652_4d4c;

/** Schema version written to PRAGMA user_version. */
export const RUNWAY_SCHEMA_VERSION = 3;

/**
 * Directory beside the database holding the pre-migration copy and the
 * automatic pre-import backups (VERM-51).
 */
export const RUNWAY_BACKUP_DIRNAME = 'runway-backups';

/**
 * Schema v1 DDL. Exported so the snapshot import (VERM-51) can compare a
 * snapshot's schema with exactly what this version creates.
 */
export const RUNWAY_SCHEMA_V1 = `
CREATE TABLE runway_entry (
  workspace_id TEXT    NOT NULL CHECK (length(workspace_id) > 0),
  issue_id     TEXT    NOT NULL CHECK (length(issue_id) > 0),
  focus        INTEGER NOT NULL DEFAULT 0 CHECK (focus IN (0, 1)),
  focus_rank   INTEGER          CHECK (focus_rank BETWEEN 1 AND 3),
  why_now      TEXT,
  deferred     INTEGER NOT NULL DEFAULT 0 CHECK (deferred IN (0, 1)),
  updated_at   TEXT    NOT NULL,
  PRIMARY KEY (workspace_id, issue_id),
  CHECK (focus_rank IS NULL OR focus = 1)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX runway_entry_rank_unique
  ON runway_entry (workspace_id, focus_rank)
  WHERE focus_rank IS NOT NULL;

CREATE TABLE dismissal (
  workspace_id      TEXT NOT NULL CHECK (length(workspace_id) > 0),
  issue_id          TEXT NOT NULL CHECK (length(issue_id) > 0),
  dismissed_week_of TEXT NOT NULL CHECK (dismissed_week_of IS date(dismissed_week_of)),
  PRIMARY KEY (workspace_id, issue_id)
) STRICT, WITHOUT ROWID;
`;

/**
 * What schema v2 adds to v1: the Workspace Runway order (VERM-78). `item_id`
 * is a namespaced ticket ID (`yt:…` / `jira:…`) or `sec:` / `note:` plus a
 * UUID; `text` is a section title or note body, NULL for tickets.
 */
export const RUNWAY_SCHEMA_V2_ADDITIONS = `
CREATE TABLE runway_item (
  workspace_id TEXT    NOT NULL CHECK (length(workspace_id) > 0),
  item_id      TEXT    NOT NULL CHECK (length(item_id) > 0),
  kind         TEXT    NOT NULL CHECK (kind IN ('issue', 'section', 'note')),
  position     INTEGER NOT NULL CHECK (position >= 1),
  depth        INTEGER NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 4),
  text         TEXT,
  added_at     TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  PRIMARY KEY (workspace_id, item_id)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX runway_item_position
  ON runway_item (workspace_id, position);
`;

/** The complete schema v2 DDL: v1 plus the v2 additions. */
export const RUNWAY_SCHEMA_V2 = RUNWAY_SCHEMA_V1 + RUNWAY_SCHEMA_V2_ADDITIONS;

/**
 * What schema v3 adds (VERM-244): one marker per applied step of a
 * coordinated local operation, keyed by operation, recovery action ('' for
 * the operation's own steps) and step, so a marker left by an interrupted
 * Complete can never be taken for one written by a later Discard.
 */
export const RUNWAY_SCHEMA_V3_ADDITIONS = `
CREATE TABLE operation_step_marker (
  operation_id TEXT    NOT NULL CHECK (length(operation_id) > 0),
  action_id    TEXT    NOT NULL DEFAULT '',
  step_no      INTEGER NOT NULL CHECK (step_no >= 1),
  applied_at   TEXT    NOT NULL,
  PRIMARY KEY (operation_id, action_id, step_no)
) STRICT, WITHOUT ROWID;
`;

/** The complete schema v3 DDL. */
export const RUNWAY_SCHEMA_V3 = RUNWAY_SCHEMA_V2 + RUNWAY_SCHEMA_V3_ADDITIONS;

/** The current schema's complete DDL. */
export const RUNWAY_SCHEMA_CURRENT = RUNWAY_SCHEMA_V3;

/** What takes a file from version `n` to `n + 1`. */
const RUNWAY_MIGRATIONS: Readonly<Record<number, string>> = {
  1: RUNWAY_SCHEMA_V2_ADDITIONS,
  2: RUNWAY_SCHEMA_V3_ADDITIONS,
};

/** The tables each schema version holds. */
export const RUNWAY_V1_TABLES = ['runway_entry', 'dismissal'] as const;
export const RUNWAY_V2_TABLES = [...RUNWAY_V1_TABLES, 'runway_item'] as const;

function tablesOfVersion(version: number): readonly string[] {
  return version === 1 ? RUNWAY_V1_TABLES : RUNWAY_V2_TABLES;
}

export type RunwayDbErrorCode =
  | 'not-a-database' // the file is not SQLite at all
  | 'foreign-database' // SQLite, but not a Vermilian Runway database
  | 'newer-schema' // written by a newer Vermilian; refuse rather than guess
  | 'incomplete-schema' // Vermilian's application_id but no schema version, or missing tables
  | 'migration-backup-failed' // the pre-migration copy failed; the file keeps its older version
  | 'durability-settings'; // macOS: durable commits (fullfsync) could not be established (VERM-265)

export class RunwayDbError extends Error {
  constructor(
    readonly code: RunwayDbErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RunwayDbError';
  }
}

type HeaderState = 'empty' | 'current' | { older: number };

// Checks the header of an open database: 'empty' needs the schema, an older
// version needs its migrations, 'current' is ready. Throws when it must not
// be used.
function checkHeader(db: DatabaseSync, path: string): HeaderState {
  const header = classifyHeader(db, RUNWAY_APPLICATION_ID, RUNWAY_SCHEMA_VERSION);
  switch (header.kind) {
    case 'empty':
      return 'empty';
    case 'foreign':
      throw new RunwayDbError('foreign-database', `Not a Vermilian Runway database: ${path}`);
    case 'newer':
      throw new RunwayDbError(
        'newer-schema',
        `Runway database schema v${header.version} is newer than this version of Vermilian supports (v${RUNWAY_SCHEMA_VERSION}): ${path}`,
      );
    case 'unversioned':
      throw new RunwayDbError('incomplete-schema', `Runway database has no schema version: ${path}`);
    case 'older': {
      const missing = missingTables(db, tablesOfVersion(header.version));
      if (missing.length > 0) {
        throw new RunwayDbError(
          'incomplete-schema',
          `Runway database v${header.version} is missing ${missing.join(', ')}: ${path}`,
        );
      }
      return { older: header.version };
    }
    case 'current':
      return 'current';
  }
}

// ─── Pre-migration copy ─────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * `runway-pre-v<target>-migration-YYYYMMDD-HHMMSS[-N].sqlite` in local time,
 * where `target` is the schema the file is about to be migrated to. The
 * name deliberately differs from the pre-import backups, so their retention
 * never removes the pre-migration copy.
 */
export function preMigrationFileName(now: Date, sequence = 1, target: number = RUNWAY_SCHEMA_VERSION): string {
  const stamp =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}` +
    `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `runway-pre-v${target}-migration-${stamp}${sequence > 1 ? `-${sequence}` : ''}.sqlite`;
}

/**
 * Checks a pre-migration copy against the live database at its older
 * version: intact, a Vermilian Runway file at that version, and holding the
 * same number of rows in every table of that version. Throws when it does not.
 */
export function verifyPreMigrationCopy(copyPath: string, live: DatabaseSync, version = 1): void {
  verifyCopyAgainstLive(copyPath, live, {
    applicationId: RUNWAY_APPLICATION_ID,
    userVersion: version,
    tables: tablesOfVersion(version),
  });
}

// Writes a verified VACUUM INTO copy of the open older database under a name
// nothing else holds (sqliteStore.writeVerifiedCopy: never overwrites, removes
// a copy that fails verification). Any failure is a 'migration-backup-failed'
// error.
function writePreMigrationCopy(db: DatabaseSync, path: string, version: number, opts: Required<OpenRunwayDbOptions>): string {
  try {
    const now = opts.now();
    return writeVerifiedCopy(db, {
      dir: opts.backupDir,
      fileName: (sequence) => preMigrationFileName(now, sequence),
      verify: (copyPath, live) => opts.verifyBackup(copyPath, live, version),
    });
  } catch (err) {
    throw new RunwayDbError(
      'migration-backup-failed',
      `Could not write the pre-migration copy of ${path}, so it was left at schema v${version}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

export interface OpenRunwayDbOptions {
  /** Where the pre-migration copy goes. Default: `runway-backups` beside the file. */
  backupDir?: string;
  /** Clock for the copy's file name. */
  now?: () => Date;
  /** Verifies the copy (of a file at `version`) before migrating. Replaceable for tests only. */
  verifyBackup?: (copyPath: string, live: DatabaseSync, version: number) => void;
  /** Selects the durability settings (VERM-265); default process.platform. */
  platform?: NodeJS.Platform;
  /** Establishes the durability settings on the writable connection. Replaceable for tests only. */
  durability?: (db: DatabaseSync) => void;
}

/**
 * Opens the Runway database at `path`, creating it with the current schema if
 * the file is missing or empty, and migrating an older file to the current
 * version after writing a verified pre-migration copy. Refuses — without
 * modifying the file — anything that is not SQLite, not a Vermilian Runway
 * database, or written by a newer schema, and leaves an older file at its
 * version if its copy cannot be written. The caller owns the returned handle
 * and must close it.
 */
export function openRunwayDb(path: string, options: OpenRunwayDbOptions = {}): DatabaseSync {
  const opts: Required<OpenRunwayDbOptions> = {
    backupDir: options.backupDir ?? join(dirname(path), RUNWAY_BACKUP_DIRNAME),
    now: options.now ?? (() => new Date()),
    verifyBackup: options.verifyBackup ?? verifyPreMigrationCopy,
    platform: options.platform ?? process.platform,
    durability: options.durability ?? ((d: DatabaseSync) => applyDurabilitySettings(d, options.platform ?? process.platform)),
  };
  const db = new DatabaseSync(path);
  try {
    const state = checkHeader(db, path);
    // After the read-only header check (so a foreign or damaged file is still
    // refused as before) and before anything is written, the pre-migration
    // copy, migration and creation included (VERM-265).
    try {
      opts.durability(db);
    } catch (err) {
      throw new RunwayDbError('durability-settings', `The Runway database was not opened: ${(err as Error).message}`);
    }
    // VACUUM INTO cannot run inside a transaction, so the copy is taken
    // first. Each migration only adds a table, so a Desk write landing
    // between the copy and the lock loses nothing.
    if (typeof state === 'object') writePreMigrationCopy(db, path, state.older, opts);
    if (state !== 'current') {
      // BEGIN IMMEDIATE takes the write lock, then the header is re-checked so
      // two openers cannot both create or migrate the schema.
      inImmediateTransaction(db, () => {
        const locked = checkHeader(db, path);
        if (locked === 'empty') {
          db.exec(RUNWAY_SCHEMA_CURRENT);
          db.exec(`PRAGMA application_id = ${RUNWAY_APPLICATION_ID}`);
        } else if (typeof locked === 'object') {
          for (let v = locked.older; v < RUNWAY_SCHEMA_VERSION; v++) db.exec(RUNWAY_MIGRATIONS[v]);
        }
        if (locked !== 'current') db.exec(`PRAGMA user_version = ${RUNWAY_SCHEMA_VERSION}`);
      });
    }
    return db;
  } catch (err) {
    db.close();
    if (err instanceof RunwayDbError) throw err;
    if (isNotADatabaseError(err)) {
      throw new RunwayDbError('not-a-database', `Not an SQLite database: ${path}`);
    }
    throw err;
  }
}

/**
 * Returns `id` when it is a namespaced Jira issue ID (`jira:DEMO-123`).
 * Only Jira issues have Runway metadata in this database; YouTrack issues keep
 * theirs in YouTrack, so a `yt:` or bare ID here is a caller bug.
 */
export function requireJiraIssueId(id: string): NamespacedIssueId {
  if (parseIssueId(id).kind !== 'jira') {
    throw new Error(`Runway database holds Jira issues only, got ${JSON.stringify(id)}`);
  }
  return id as NamespacedIssueId;
}
