// Membership provenance: the identity a provenance row is bound to, and the
// checks that decide whether a row still proves that an import's coordinated
// operation added a membership (VERM-146, ADR-0015 D13).
//
// A membership is a MembershipIdentity (workspaceStore.ts): the tracker kind,
// the tracker's normalised server or site, and the project ID. The same
// project ID on another tracker is another membership, so the identity is
// part of the coordinated operation's item key and of the provenance row.
//
// A row proves a membership only while every one of these holds:
//   - its checksum is valid and its operation ID is a UUID;
//   - its operation is present, is an import association, and recorded this
//     membership, on this workspace, as an item it adds (after-image naming
//     the operation). A row is never taken as proof on the strength of the
//     project being present;
//   - its workspace is present and valid, and the workspace's tracker is
//     the row's tracker;
//   - the workspace holds the project exactly once, in the recorded folder.
//
// A failed check is either `rejected` (what was found contradicts the row) or
// `cannot-be-verified` (something the check needs is missing or unusable);
// both mean "not proven". No Electron import, so it runs under vitest.

import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceDocument } from '../../shared/workspaceSchema';
import { rowChecksum } from './stateDb';
import { getWorkspaceIn, sameMembership, trackerServerIdentity, type MembershipIdentity } from './workspaceStore';

export const IMPORT_ASSOCIATION_KIND = 'local.import-association';

const MEMBERSHIP_PREFIX = 'membership:';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The tracker a workspace's memberships belong to, or null when its URL is unusable. */
export function workspaceTracker(doc: Pick<WorkspaceDocument, 'backend'>): Omit<MembershipIdentity, 'projectId'> | null {
  const server = trackerServerIdentity(doc.backend);
  return server === null ? null : { trackerKind: doc.backend.kind, server };
}

/**
 * A membership's coordinated-operation item key: `membership:` and the
 * identity as JSON with its keys in a fixed order, so equal identities give
 * equal keys.
 */
export function membershipItemKey(m: MembershipIdentity): string {
  return `${MEMBERSHIP_PREFIX}${JSON.stringify({ trackerKind: m.trackerKind, server: m.server, projectId: m.projectId })}`;
}

/** The identity a membership item key names; throws for any other key. */
export function membershipOfKey(key: string): MembershipIdentity {
  const bad = () => new Error(`Not a membership item: ${JSON.stringify(key)}`);
  if (!key.startsWith(MEMBERSHIP_PREFIX)) throw bad();
  let v: unknown;
  try {
    v = JSON.parse(key.slice(MEMBERSHIP_PREFIX.length));
  } catch {
    throw bad();
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad();
  const o = v as Record<string, unknown>;
  if ((o.trackerKind !== 'youtrack' && o.trackerKind !== 'jira') || typeof o.server !== 'string' || o.server.length === 0 || typeof o.projectId !== 'string' || o.projectId.length === 0) {
    throw bad();
  }
  const m: MembershipIdentity = { trackerKind: o.trackerKind, server: o.server, projectId: o.projectId };
  if (membershipItemKey(m) !== key) throw bad();
  return m;
}

export function isMembershipKey(key: string): boolean {
  try {
    membershipOfKey(key);
    return true;
  } catch {
    return false;
  }
}

/** Key order is fixed, as canonicalJson (coordinatedOperation.ts) writes it. */
export function memberValueOf(operationId: string): string {
  return JSON.stringify({ addedBy: operationId, member: true });
}

export interface ProvenanceRow {
  workspace_id: string;
  project_id: string;
  folder_id: string;
  tracker_kind: string;
  tracker_server: string;
  operation_id: string;
  recorded_at: string;
  checksum: string;
}

export type ProvenanceCheck = { ok: true } | { ok: false; outcome: 'rejected' | 'cannot-be-verified'; reason: string };

/** The IDs of the folders that hold `projectId`, once per occurrence. */
export function placements(doc: Pick<WorkspaceDocument, 'folders'>, projectId: string): string[] {
  return doc.folders.flatMap((f) => f.projectIds.filter((id) => id === projectId).map(() => f.id));
}

const rejected = (reason: string): ProvenanceCheck => ({ ok: false, outcome: 'rejected', reason });
const unverifiable = (reason: string): ProvenanceCheck => ({ ok: false, outcome: 'cannot-be-verified', reason });

/**
 * Whether `row` proves its membership in `db` (see the conditions above).
 * `doc` is the workspace's document when the caller has already read it;
 * otherwise it is read here.
 */
export function checkProvenance(db: DatabaseSync, row: ProvenanceRow, doc?: WorkspaceDocument | null): ProvenanceCheck {
  if (row.checksum !== rowChecksum('membership_provenance', row as unknown as Record<string, unknown>)) return rejected('the record fails its checksum');
  if (!UUID.test(row.operation_id)) return rejected('the record does not name a valid operation ID');
  if (row.tracker_kind !== 'youtrack' && row.tracker_kind !== 'jira') return rejected('the record does not name a tracker kind');
  const recorded: MembershipIdentity = { trackerKind: row.tracker_kind, server: row.tracker_server, projectId: row.project_id };

  const op = db.prepare('SELECT kind FROM operation WHERE operation_id = ?').get(row.operation_id) as { kind: string } | undefined;
  if (!op) return unverifiable(`its operation ${row.operation_id} is not present`);
  if (op.kind !== IMPORT_ASSOCIATION_KIND) return rejected(`its operation ${row.operation_id} is not an import's project association`);
  const image = db
    .prepare("SELECT after_value FROM operation_image WHERE operation_id = ? AND store = 'state' AND workspace_id = ? AND item_key = ?")
    .get(row.operation_id, row.workspace_id, membershipItemKey(recorded)) as { after_value: string | null } | undefined;
  if (!image || image.after_value !== memberValueOf(row.operation_id)) {
    return rejected(`its operation ${row.operation_id} did not record adding this membership on this tracker`);
  }

  let document = doc;
  if (document === undefined) {
    const read = getWorkspaceIn(db, row.workspace_id);
    if (!read) return unverifiable(`workspace ${row.workspace_id} is not present`);
    if (!read.ok) return unverifiable(`workspace ${row.workspace_id} is not valid`);
    document = read.workspace.document;
  }
  if (document === null) return unverifiable(`workspace ${row.workspace_id} is missing or not valid`);
  const tracker = workspaceTracker(document);
  if (!tracker) return unverifiable(`workspace ${row.workspace_id}'s tracker cannot be determined: its server URL is not usable`);
  if (!sameMembership({ ...tracker, projectId: row.project_id }, recorded)) {
    return rejected(`workspace ${row.workspace_id} now points at another tracker (${tracker.trackerKind} ${tracker.server}, not ${row.tracker_kind} ${row.tracker_server})`);
  }
  const at = placements(document, row.project_id);
  if (at.length !== 1 || at[0] !== row.folder_id) return rejected('the membership is no longer held exactly once in the recorded folder');
  return { ok: true };
}

/** A provenance row with its checksum, for `membership` added by `operationId` in `folderId`. */
export function provenanceRowFor(workspaceId: string, membership: MembershipIdentity, folderId: string, operationId: string, recordedAt: string): ProvenanceRow {
  const row = {
    workspace_id: workspaceId,
    project_id: membership.projectId,
    folder_id: folderId,
    tracker_kind: membership.trackerKind,
    tracker_server: membership.server,
    operation_id: operationId,
    recorded_at: recordedAt,
  };
  return { ...row, checksum: rowChecksum('membership_provenance', row) };
}

export function insertProvenance(db: DatabaseSync, row: ProvenanceRow): void {
  db.prepare(
    'INSERT INTO membership_provenance (workspace_id, project_id, folder_id, tracker_kind, tracker_server, operation_id, recorded_at, checksum) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(row.workspace_id, row.project_id, row.folder_id, row.tracker_kind, row.tracker_server, row.operation_id, row.recorded_at, row.checksum);
}

/** A provenance record that was not kept, and why. Carries IDs only, never a document. */
export interface ProvenanceNotKept {
  workspaceId: string;
  projectId: string;
  outcome: 'rejected' | 'cannot-be-verified';
  reason: string;
}

/**
 * Checks every provenance row in `db` and deletes each one that does not
 * prove its membership, so a restored database never reactivates stale or
 * orphaned provenance. Deleting a row only withdraws proof: the membership
 * itself is untouched, and compensation then leaves it alone. Runs inside the
 * caller's transaction. A database without the table (before v5) has none.
 */
export function pruneUnprovenProvenance(db: DatabaseSync): { kept: number; removed: ProvenanceNotKept[] } {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'membership_provenance'").get();
  if (!exists) return { kept: 0, removed: [] };
  const rows = db.prepare('SELECT * FROM membership_provenance ORDER BY workspace_id, project_id').all() as unknown as ProvenanceRow[];
  const removed: ProvenanceNotKept[] = [];
  for (const row of rows) {
    const check = checkProvenance(db, row);
    if (check.ok) continue;
    db.prepare('DELETE FROM membership_provenance WHERE workspace_id = ? AND project_id = ?').run(row.workspace_id, row.project_id);
    removed.push({ workspaceId: row.workspace_id, projectId: row.project_id, outcome: check.outcome, reason: check.reason });
  }
  return { kept: rows.length - removed.length, removed };
}
