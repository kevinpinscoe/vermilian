// Workspaces recovered from another computer's state database (VERM-259,
// Kevin's D3 of 2026-12-21; ADR-0014 §2, ADR-0015 D12).
//
// Restoring another computer's state database is last-resort disaster
// recovery, never a way to move workspaces (Export and Import is). When it
// happens, by either entry point — a restore through the recovery interface,
// or a database found at start-up whose installation ID is another
// computer's — every workspace it holds is recorded here as awaiting
// confirmation, in the same transaction that adopts the database (stateDb's
// quarantineForeign). Until the user confirms a workspace's identity, its
// tracker and server or site, whether its credential reference is valid on
// this computer, and any unresolved operation or recovery conflict, nothing
// is sent to its tracker: no credential is resolved for it at all.
// Credentials are never transferred, substituted or rebound by any of this.
//
// The record is a row of the `finding` table (schema v1), one per workspace,
// unresolved until confirmed. It lives in the state database itself, so it is
// written atomically with the adoption, survives a restart, travels with a
// backup taken while it is pending, and needs no schema change. Unlike other
// diagnostic findings it is a safety record and is never rebuilt or cleared
// except by a confirmation.
//
// Same-computer restores and existing local workspaces are unaffected: only
// a database written by another installation records anything.
//
// No import of stateDb at run time: stateDb imports this module.

import type { DatabaseSync } from 'node:sqlite';

/** The `finding.check_id` of a recovered workspace awaiting confirmation. */
export const RECOVERY_CHECK_ID = 'workspace-recovery-identity';

/** How the other computer's database arrived. */
export type RecoveryVia = 'startup' | 'restore' | 'salvage';

export interface PendingRecoveredWorkspace {
  workspaceId: string;
  /** The installation that wrote the database; 'unknown' when it could not be read. */
  sourceInstallationId: string;
  via: RecoveryVia;
  detectedAt: string;
}

const findingId = (workspaceId: string) => `${RECOVERY_CHECK_ID}:${workspaceId}`;

/**
 * Records every workspace in `db` as recovered from `source` and awaiting
 * confirmation. A workspace already awaiting confirmation is recorded again
 * with the newer source; a confirmed one is unconfirmed again, because what it
 * holds now came from another computer. The caller runs it inside the
 * transaction that adopts the database. Returns the workspace IDs, sorted.
 */
export function recordRecoveredWorkspacesIn(
  db: DatabaseSync,
  r: { source: string; via: RecoveryVia; at: string; workspaceIds?: string[] },
): string[] {
  const ids =
    r.workspaceIds ??
    (db.prepare('SELECT id FROM workspace ORDER BY id').all() as { id: string }[]).map((row) => row.id);
  const upsert = db.prepare(
    `INSERT INTO finding (finding_id, check_id, severity, subject, detail, first_seen_at, last_run_id, resolved_at)
     VALUES (?, ?, 'blocking', ?, ?, ?, NULL, NULL)
     ON CONFLICT (finding_id) DO UPDATE SET detail = excluded.detail, first_seen_at = excluded.first_seen_at, resolved_at = NULL`,
  );
  for (const id of ids) {
    upsert.run(findingId(id), RECOVERY_CHECK_ID, id, JSON.stringify({ sourceInstallationId: r.source, via: r.via }), r.at);
  }
  return [...ids].sort();
}

/** The recovered workspaces awaiting confirmation, by workspace ID. Throws when the record cannot be read. */
export function pendingRecoveredWorkspacesIn(db: DatabaseSync): PendingRecoveredWorkspace[] {
  const rows = db
    .prepare('SELECT subject, detail, first_seen_at FROM finding WHERE check_id = ? AND resolved_at IS NULL ORDER BY subject')
    .all(RECOVERY_CHECK_ID) as { subject: string; detail: string; first_seen_at: string }[];
  return rows.map((row) => {
    let detail: { sourceInstallationId?: unknown; via?: unknown } = {};
    try {
      detail = JSON.parse(row.detail) as typeof detail;
    } catch {
      /* an unreadable detail still leaves the workspace unconfirmed */
    }
    return {
      workspaceId: row.subject,
      sourceInstallationId: typeof detail.sourceInstallationId === 'string' ? detail.sourceInstallationId : 'unknown',
      via: detail.via === 'restore' || detail.via === 'salvage' ? detail.via : 'startup',
      detectedAt: row.first_seen_at,
    };
  });
}

/** True while `workspaceId` was recovered from another computer and is not confirmed. Throws when that cannot be read. */
export function isRecoveredWorkspaceUnconfirmedIn(db: DatabaseSync, workspaceId: string): boolean {
  return (
    db.prepare('SELECT 1 FROM finding WHERE finding_id = ? AND check_id = ? AND resolved_at IS NULL').get(findingId(workspaceId), RECOVERY_CHECK_ID) !==
    undefined
  );
}

/** Marks a recovered workspace confirmed. Returns false when it was not awaiting confirmation. */
export function markRecoveredWorkspaceConfirmedIn(db: DatabaseSync, workspaceId: string, at: string): boolean {
  const r = db
    .prepare('UPDATE finding SET resolved_at = ? WHERE finding_id = ? AND check_id = ? AND resolved_at IS NULL')
    .run(at, findingId(workspaceId), RECOVERY_CHECK_ID);
  return Number(r.changes) === 1;
}
