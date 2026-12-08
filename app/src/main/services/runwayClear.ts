// Clear Runway recovery copies (VERM-224).
//
// Clear Runway removes one workspace's runway_item rows. Before it does, it
// writes an automatic backup of the whole Runway database with the existing
// pre-import backup mechanism (writeRunwayBackup, VERM-104), and records here,
// per workspace, which backup holds the Runway as it was. Restore reads only
// that workspace's rows from the backup and writes them back exactly, so other
// workspaces' Runways, the Jira Desk, dismissals and everything else stay as
// they are now — never as they were when the backup was written.
//
// The record is a small JSON file beside the Runway database, replaced
// atomically (write to a temporary file, then rename). A workspace's record
// is replaced by its next Clear Runway and removed by a successful Restore.
// A Markdown import in Replace existing Runway mode (VERM-225) writes the same
// record, with cause `replace`, for the Runway it replaces.
// Backups a record names are protected from the automatic backup retention,
// so a later import cannot remove the copy a Restore needs.
//
// No Electron import: callers pass the paths and the database, so this runs
// under vitest.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RunwayClearRecovery } from '../../shared/ipc';
import type { RunwayItem } from '../../shared/runwayItem';
import type { RunwayRestoreRow } from './runwayItemStore';

export const RUNWAY_CLEAR_RECOVERY_FILENAME = 'runway-clear-recovery.json';

/** One workspace's recovery record. */
export interface RunwayClearRecord extends Omit<RunwayClearRecovery, 'cause'> {
  /** Absent for records written before VERM-225: Clear Runway. */
  cause?: RunwayClearRecovery['cause'];
  /** File name of the backup in the backup directory. */
  backup: string;
}

export interface RunwayClearRecoveryStore {
  read(workspaceId: string): RunwayClearRecord | null;
  write(workspaceId: string, record: RunwayClearRecord | null): void;
  /** Absolute paths of every backup a record names (protected from retention). */
  protectedBackups(): string[];
  /** The backup's absolute path, or null when it no longer exists. */
  backupPath(record: RunwayClearRecord): string | null;
  /** The workspace's rows as the backup holds them, in position order. Throws when unreadable. */
  rows(record: RunwayClearRecord, workspaceId: string): RunwayRestoreRow[];
}

type Records = Record<string, RunwayClearRecord>;

function isRecord(v: unknown): v is RunwayClearRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.backup === 'string' &&
    r.backup.length > 0 &&
    basename(r.backup) === r.backup &&
    typeof r.clearedAt === 'string' &&
    (r.cause === undefined || r.cause === 'clear' || r.cause === 'replace') &&
    [r.tickets, r.sections, r.notes].every((n) => Number.isInteger(n) && (n as number) >= 0)
  );
}

/** Counts of a Runway's rows by kind, for the confirmation and the record. */
export function runwayCounts(items: readonly Pick<RunwayItem, 'kind'>[]): Omit<RunwayClearRecovery, 'clearedAt' | 'cause'> {
  return {
    tickets: items.filter((i) => i.kind === 'issue').length,
    sections: items.filter((i) => i.kind === 'section').length,
    notes: items.filter((i) => i.kind === 'note').length,
  };
}

/**
 * The recovery records in `<stateDir>/runway-clear-recovery.json`, for
 * backups written to `backupDir`.
 */
export function createRunwayClearRecoveryStore(stateDir: string, backupDir: string): RunwayClearRecoveryStore {
  const file = join(stateDir, RUNWAY_CLEAR_RECOVERY_FILENAME);

  function load(): Records {
    if (!existsSync(file)) return {};
    // A damaged file is an error, never an empty record set: treating it as
    // empty would let a Clear Runway replace a record a Restore still needs.
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${RUNWAY_CLEAR_RECOVERY_FILENAME} is not a recovery record file`);
    }
    const out: Records = {};
    for (const [id, rec] of Object.entries(parsed as Record<string, unknown>)) {
      if (isRecord(rec)) out[id] = rec;
    }
    return out;
  }

  function save(records: Records): void {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  return {
    read(workspaceId) {
      return load()[workspaceId] ?? null;
    },
    write(workspaceId, record) {
      const records = load();
      if (record) records[workspaceId] = record;
      else delete records[workspaceId];
      save(records);
    },
    protectedBackups() {
      if (!existsSync(file)) return [];
      return Object.values(load()).map((r) => join(backupDir, r.backup));
    },
    backupPath(record) {
      const path = join(backupDir, record.backup);
      return existsSync(path) ? path : null;
    },
    rows(record, workspaceId) {
      const path = join(backupDir, record.backup);
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT item_id, kind, position, depth, text, added_at, updated_at
             FROM runway_item WHERE workspace_id = ? ORDER BY position`,
          )
          .all(workspaceId) as unknown as {
          item_id: string;
          kind: RunwayRestoreRow['kind'];
          position: number | bigint;
          depth: number | bigint;
          text: string | null;
          added_at: string;
          updated_at: string;
        }[];
        return rows.map((r) => ({
          itemId: r.item_id,
          kind: r.kind,
          position: Number(r.position),
          depth: Number(r.depth),
          text: r.text,
          addedAt: r.added_at,
          updatedAt: r.updated_at,
        }));
      } finally {
        db.close();
      }
    },
  };
}
