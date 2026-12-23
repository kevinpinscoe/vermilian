// Project association during a Markdown Runway import: the coordinated
// operation and its recovery (VERM-146, VERM-133, ADR-0015 D13).
//
// One import that adds projects to a workspace is one coordinated local
// operation of kind `local.import-association` (VERM-244). It extends the
// shared operation journal (VERM-176); there is no second mechanism:
//
//   - The journal gives each operation a unique ID and records its intent,
//     the before- and after-image of every item and a lock on the workspace
//     in one state transaction, before anything is written. The record stays
//     until every write is confirmed, or until Kevin's recovery decision.
//   - An optional Runway step (the import's own Runway rows, supplied by the
//     caller) runs first, with its step marker and a verified Runway backup.
//   - The membership step adds each selected project to the workspace, as one
//     item per project, in one state transaction with its step status.
//
// A membership item is `membership:<project ID>` (the YouTrack project's ID,
// or the Jira project key). Its value says what can be proven about the
// membership (VERM-146 correction, ADR-0015 D13):
//
//   - absent (null): the workspace holds the project in no folder;
//   - `{"addedBy":"<operation ID>","member":true}`: the workspace holds it,
//     and a `membership_provenance` row proves that operation added it and
//     that it is unchanged since (held exactly once, in the folder recorded);
//   - `{"member":true}`: held, but not proven to be any operation's: it
//     existed before, was added independently, or was removed and re-added
//     after the operation (the state database's triggers delete a provenance
//     row on any change to its membership, whatever wrote the workspace);
//   - `{"member":true,"provenance":"invalid"}`: held, with a provenance row
//     that fails its checksum or no longer matches the document;
//   - `{"membership":"unknown"}`: the workspace is missing or not valid, so
//     whether it holds the project is unknown; never taken as absent.
//
// The membership step is add-only and its after-image names the operation's
// own ID, so the step writes the membership and its provenance row in one
// state transaction, and only for a project the workspace does not hold: a
// project held before is not an item, and a write that finds the project
// already held refuses rather than claim it. Existing memberships are never
// attributed to an operation.
//
// Recovery is the coordinator's, unchanged: after an interruption the
// operation is settled at the next start from its records (completed when
// every step's own evidence confirms it, otherwise applied-unverified with
// its lock kept; a started step is never assumed not to have run), and
// Kevin chooses Complete, Discard or Leave unresolved. Discard moves an item
// back to its before-image (absent) only while it holds the after-image, so
// it removes only a membership proven to be this operation's and unchanged;
// any other value (independently added, changed, re-added, provenance
// missing or invalid, workspace missing or invalid) is a conflict: nothing in
// that step is changed, the operation stays recoverable, and each conflict is
// reported with what was found. Recovery is idempotent: an item already at
// its target is not written again.
//
// Nothing here claims atomicity across stores or protection against a writer
// that ignores the workspace lock: the guarantees are the journal's (a
// recorded intent, images, locks and per-step evidence), not a transaction.
// No tracker is read or written. No Electron import, so it runs under vitest.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceDocument } from '../../shared/workspaceSchema';
import {
  CoordinatedOperations,
  CoordinatedStepError,
  RecoveryRefusedError,
  canonicalJson,
  type CoordinatedFaults,
  type CoordinatedInspection,
  type CoordinatedStepPlan,
  type ItemValue,
  type ItemWrite,
  type RunwayParticipant,
  type StateParticipant,
} from './coordinatedOperation';
import { JournalRefusedError, type OperationJournal } from './operationJournal';
import { rowChecksum, type OperationStatus } from './stateDb';
import type { StateStore } from './stateStore';
import { getWorkspaceIn, updateWorkspaceIn } from './workspaceStore';

export const IMPORT_ASSOCIATION_KIND = 'local.import-association';

const MEMBERSHIP_PREFIX = 'membership:';
/** Held, but not proven to be any operation's. */
export const HELD_UNPROVEN_VALUE = '{"member":true}';
/** Held, with a provenance row that fails its checksum or no longer matches. */
export const HELD_PROVENANCE_INVALID_VALUE = '{"member":true,"provenance":"invalid"}';
/** The workspace is missing or not valid: membership unknown, never absent. */
export const MEMBERSHIP_UNKNOWN_VALUE = '{"membership":"unknown"}';
/** The folder a project goes into when the workspace has none. */
const NEW_FOLDER = { id: 'folder-projects', name: 'Projects' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A membership item's value when operation `operationId` is proven to have added it. */
export function memberValueOf(operationId: string): string {
  return canonicalJson({ addedBy: operationId, member: true });
}

/** The operation a value proves added the membership, or null. */
function addedByOf(value: ItemValue): string | null {
  if (value === null) return null;
  try {
    const v = JSON.parse(value) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length !== 2 || o.member !== true || typeof o.addedBy !== 'string' || !UUID.test(o.addedBy)) return null;
    return value === memberValueOf(o.addedBy) ? o.addedBy : null;
  } catch {
    return null;
  }
}

export function membershipItemKey(projectId: string): string {
  return `${MEMBERSHIP_PREFIX}${projectId}`;
}

function projectOfKey(key: string): string {
  if (!key.startsWith(MEMBERSHIP_PREFIX) || key.length === MEMBERSHIP_PREFIX.length) throw new Error(`Not a membership item: ${JSON.stringify(key)}`);
  return key.slice(MEMBERSHIP_PREFIX.length);
}

function holds(doc: Pick<WorkspaceDocument, 'folders'>, projectId: string): boolean {
  return doc.folders.some((f) => f.projectIds.includes(projectId));
}

/** `doc` with `projectId` added to its first folder (or a new Projects folder). Already held: unchanged. */
export function withProject(doc: WorkspaceDocument, projectId: string): WorkspaceDocument {
  if (holds(doc, projectId)) return doc;
  if (doc.folders.length === 0) {
    return { ...doc, folders: [{ id: NEW_FOLDER.id, name: NEW_FOLDER.name, order: 0, parentId: null, projectIds: [projectId] }] };
  }
  const first = [...doc.folders].sort((a, b) => a.order - b.order)[0].id;
  return { ...doc, folders: doc.folders.map((f) => (f.id === first ? { ...f, projectIds: [...f.projectIds, projectId] } : f)) };
}

/** `doc` without `projectId` in any folder; folders themselves are kept. */
export function withoutProject(doc: WorkspaceDocument, projectId: string): WorkspaceDocument {
  if (!holds(doc, projectId)) return doc;
  return { ...doc, folders: doc.folders.map((f) => ({ ...f, projectIds: f.projectIds.filter((id) => id !== projectId) })) };
}

interface ProvenanceRow {
  workspace_id: string;
  project_id: string;
  folder_id: string;
  operation_id: string;
  recorded_at: string;
  checksum: string;
}

function provenanceOf(db: DatabaseSync, workspaceId: string, projectId: string): ProvenanceRow | undefined {
  return db.prepare('SELECT * FROM membership_provenance WHERE workspace_id = ? AND project_id = ?').get(workspaceId, projectId) as ProvenanceRow | undefined;
}

/** The IDs of the folders that hold `projectId`, once per occurrence. */
function placements(doc: Pick<WorkspaceDocument, 'folders'>, projectId: string): string[] {
  return doc.folders.flatMap((f) => f.projectIds.filter((id) => id === projectId).map(() => f.id));
}

/** What can be proven about one membership (see the values above). */
function membershipValue(db: DatabaseSync, workspaceId: string, doc: WorkspaceDocument | null, projectId: string): ItemValue {
  if (!doc) return MEMBERSHIP_UNKNOWN_VALUE;
  const at = placements(doc, projectId);
  if (at.length === 0) return null;
  const row = provenanceOf(db, workspaceId, projectId);
  if (!row) return HELD_UNPROVEN_VALUE;
  if (row.checksum !== rowChecksum('membership_provenance', row as unknown as Record<string, unknown>) || !UUID.test(row.operation_id) || at.length !== 1 || at[0] !== row.folder_id) {
    return HELD_PROVENANCE_INVALID_VALUE;
  }
  return memberValueOf(row.operation_id);
}

/** Why a membership item holds neither of its images, for the conflict report. */
export function describeMembershipValue(value: ItemValue): string {
  if (value === null) return 'the workspace does not hold the project';
  if (value === HELD_UNPROVEN_VALUE) return 'the workspace holds the project, but it is not proven to be this operation\'s: it was added independently, or changed, or removed and re-added since';
  if (value === HELD_PROVENANCE_INVALID_VALUE) return 'the workspace holds the project, but its provenance record fails its checksum or no longer matches the workspace';
  if (value === MEMBERSHIP_UNKNOWN_VALUE) return 'the workspace is missing or not valid, so whether it holds the project is unknown';
  const by = addedByOf(value);
  return by ? `the workspace holds the project, added by operation ${by}` : `an unrecognized value ${value}`;
}

/**
 * Workspace project memberships as items, read and written inside the
 * journal's own transaction. A write edits the stored document (unknown
 * fields kept), raises its revision once per workspace, and writes or
 * removes each membership's provenance row in the same transaction. A
 * workspace that is missing or does not parse is an error, so the step does
 * not apply. Adding refuses a project already held (it is never claimed);
 * removing refuses a membership not proven to be an operation's.
 */
export function membershipParticipant(clock: () => Date = () => new Date()): StateParticipant {
  const load = (db: DatabaseSync, workspaceId: string) => {
    const read = getWorkspaceIn(db, workspaceId);
    if (!read) throw new Error(`There is no workspace ${workspaceId} on this computer.`);
    if (!read.ok) throw new Error(`Workspace ${workspaceId} is not valid on this computer.`);
    return read.workspace;
  };
  return {
    read(db, items) {
      const docs = new Map<string, WorkspaceDocument | null>();
      return items.map((i): ItemValue => {
        const projectId = projectOfKey(i.key);
        if (!docs.has(i.workspaceId)) {
          const read = getWorkspaceIn(db, i.workspaceId);
          docs.set(i.workspaceId, read?.ok ? read.workspace.document : null);
        }
        return membershipValue(db, i.workspaceId, docs.get(i.workspaceId) ?? null, projectId);
      });
    },
    write(db, items) {
      const at = clock().toISOString();
      const byWorkspace = new Map<string, ItemWrite[]>();
      for (const i of items) {
        projectOfKey(i.key);
        if (i.value !== null && addedByOf(i.value) === null) throw new Error(`A membership item is written as added by an operation or absent, not ${i.value}.`);
        byWorkspace.set(i.workspaceId, [...(byWorkspace.get(i.workspaceId) ?? []), i]);
      }
      for (const [workspaceId, writes] of byWorkspace) {
        const ws = load(db, workspaceId);
        let doc = ws.document;
        const added: { projectId: string; operationId: string }[] = [];
        const removed: string[] = [];
        for (const w of writes) {
          const projectId = projectOfKey(w.key);
          const current = membershipValue(db, workspaceId, ws.document, projectId);
          if (w.value === null) {
            if (addedByOf(current) === null) throw new Error(`Project ${projectId} is not removed from workspace ${workspaceId}: ${describeMembershipValue(current)}.`);
            doc = withoutProject(doc, projectId);
            removed.push(projectId);
          } else {
            if (current !== null) throw new Error(`Project ${projectId} is not recorded as added to workspace ${workspaceId}: ${describeMembershipValue(current)}.`);
            doc = withProject(doc, projectId);
            added.push({ projectId, operationId: addedByOf(w.value)! });
          }
        }
        if (doc === ws.document) continue;
        // The triggers delete the provenance of every membership this update changes.
        updateWorkspaceIn(db, ws.source, doc, at, { expectedRevision: ws.revision });
        // And explicitly, so a removal never depends on the triggers alone.
        for (const projectId of removed) db.prepare('DELETE FROM membership_provenance WHERE workspace_id = ? AND project_id = ?').run(workspaceId, projectId);
        for (const a of added) {
          const at1 = placements(doc, a.projectId);
          if (at1.length !== 1) throw new Error(`Project ${a.projectId} is not held exactly once in workspace ${workspaceId} after it was added.`);
          const row = { workspace_id: workspaceId, project_id: a.projectId, folder_id: at1[0], operation_id: a.operationId, recorded_at: at };
          db.prepare('DELETE FROM membership_provenance WHERE workspace_id = ? AND project_id = ?').run(workspaceId, a.projectId);
          db.prepare('INSERT INTO membership_provenance (workspace_id, project_id, folder_id, operation_id, recorded_at, checksum) VALUES (?, ?, ?, ?, ?, ?)').run(
            row.workspace_id,
            row.project_id,
            row.folder_id,
            row.operation_id,
            row.recorded_at,
            rowChecksum('membership_provenance', row),
          );
        }
      }
    },
  };
}

// ─── Planning ───────────────────────────────────────────────────────────────

export interface ImportAssociationInput {
  workspaceId: string;
  /** Membership IDs of the selected projects, in the order shown. */
  projectIds: string[];
  /** The import's own Runway writes, applied first (omitted for a projects-only import). */
  runway?: { description: string; writes: ItemWrite[] };
  /** What the import was, for the journal (file name, mode, counts; no credential). */
  change?: unknown;
  /** SHA-256 of the staged import file, checked again before Complete. */
  stagedInputSha256?: string;
}

export interface ImportAssociationPlan {
  steps: CoordinatedStepPlan[];
  /** Projects this operation adds. */
  added: string[];
  /** Selected projects the workspace already holds: not written. */
  alreadyMember: string[];
}

/** The operation's steps against the workspace as it is now; `operationId` names the operation in each after-image. Pure. */
export function planImportAssociation(current: WorkspaceDocument, input: ImportAssociationInput, operationId: string): ImportAssociationPlan {
  const added: string[] = [];
  const alreadyMember: string[] = [];
  for (const id of input.projectIds) {
    if (typeof id !== 'string' || id.length === 0) throw new JournalRefusedError('invalid', 'A selected project has no ID. Nothing was written.');
    if (added.includes(id) || alreadyMember.includes(id)) continue;
    (holds(current, id) ? alreadyMember : added).push(id);
  }
  const steps: CoordinatedStepPlan[] = [];
  if (input.runway && input.runway.writes.length > 0) steps.push({ store: 'runway', description: input.runway.description, writes: input.runway.writes });
  if (added.length > 0) {
    steps.push({
      store: 'state',
      description: `add ${added.length} project(s) to workspace ${input.workspaceId}`,
      writes: added.map((id) => ({ workspaceId: input.workspaceId, key: membershipItemKey(id), value: memberValueOf(operationId) })),
    });
  }
  return { steps, added, alreadyMember };
}

// ─── The service ────────────────────────────────────────────────────────────

export type ImportAssociationKillPoint = 'before-runway' | 'after-runway' | 'before-membership' | 'after-membership';
export const IMPORT_ASSOCIATION_KILL_POINTS: readonly ImportAssociationKillPoint[] = ['before-runway', 'after-runway', 'before-membership', 'after-membership'];

export interface ImportAssociationDeps {
  store: StateStore;
  journal: OperationJournal;
  /** Needed only when an operation has a Runway step (or one is being recovered). */
  runway?: RunwayParticipant;
  now?: () => Date;
  /** Tests and the isolated e2e build only: stops the process at a step boundary. */
  kill?: (point: ImportAssociationKillPoint) => void;
}

export type ImportAssociationResult =
  | { ok: true; operationId: string | null; added: string[]; alreadyMember: string[] }
  | { ok: false; message: string; operationId?: string; status?: OperationStatus };

export type ImportAssociationAction = 'complete' | 'discard' | 'leave';

/** One item a recovery action refused to change, with what was found there. */
export interface MembershipConflict {
  workspaceId: string;
  key: string;
  /** Set for a membership item. */
  projectId?: string;
  detail: string;
}

export type ImportAssociationDecision =
  | { ok: true; status: OperationStatus | 'unresolved' }
  | { ok: false; message: string; reasons: string[]; conflicts?: MembershipConflict[] };

export class ImportAssociation {
  constructor(private readonly deps: ImportAssociationDeps) {}

  /** The coordinator; `stores` names each step's store, for the kill points. */
  private coordinator(stores: readonly string[] = []): CoordinatedOperations {
    const kill = this.deps.kill;
    const point = (stepNo: number | undefined, when: 'before' | 'after'): ImportAssociationKillPoint =>
      `${when}-${stores[(stepNo ?? 1) - 1] === 'runway' ? 'runway' : 'membership'}`;
    const faults: CoordinatedFaults | undefined = kill
      ? {
          'before-apply': ({ stepNo }) => kill(point(stepNo, 'before')),
          'after-apply': ({ stepNo }) => kill(point(stepNo, 'after')),
        }
      : undefined;
    return new CoordinatedOperations(
      this.deps.journal,
      this.deps.store,
      { state: membershipParticipant(() => this.now()), ...(this.deps.runway ? { runway: this.deps.runway } : {}) },
      // Every local write path checks the workspace locks inside the application write gate (VERM-247).
      { writeGateEnforced: true, faults },
    );
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * Applies an import's project association (and its Runway rows, when
   * given). Runs inside the application write gate's exclusive turn (the
   * caller's). Returns ok only once the operation is completed; an
   * interrupted or failed one is reported with its ID and status, never as
   * done.
   */
  async apply(input: ImportAssociationInput): Promise<ImportAssociationResult> {
    const read = await this.deps.journal._read('Reading the workspace', (db) => getWorkspaceIn(db, input.workspaceId));
    if (!read) return { ok: false, message: `There is no workspace ${input.workspaceId} on this computer. Nothing was changed.` };
    if (!read.ok) return { ok: false, message: `Workspace ${input.workspaceId} is not valid on this computer. Nothing was changed.` };
    // The operation's ID is chosen first: its membership after-images name it.
    const newOperationId = randomUUID();
    let plan: ImportAssociationPlan;
    try {
      plan = planImportAssociation(read.workspace.document, input, newOperationId);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    // Nothing to add and no Runway rows: there is no operation.
    if (plan.steps.length === 0) return { ok: true, operationId: null, added: [], alreadyMember: plan.alreadyMember };
    const coord = this.coordinator(plan.steps.map((s) => s.store));
    let operationId: string | undefined;
    try {
      const handle = await coord.begin({
        operationId: newOperationId,
        kind: IMPORT_ASSOCIATION_KIND,
        workspaceIds: [input.workspaceId],
        change: { import: input.change ?? null, added: plan.added, alreadyMember: plan.alreadyMember },
        stagedInputSha256: input.stagedInputSha256,
        steps: plan.steps,
      });
      operationId = handle.operationId;
      const r = await handle.run();
      if (r.status !== 'completed') {
        return { ok: false, message: `The import's project association is ${r.status}; it is not complete.`, operationId: r.operationId, status: r.status };
      }
      return { ok: true, operationId: r.operationId, added: plan.added, alreadyMember: plan.alreadyMember };
    } catch (err) {
      if (err instanceof CoordinatedStepError) return { ok: false, message: err.message, operationId: err.operationId, status: err.status };
      if (err instanceof JournalRefusedError) return { ok: false, message: err.message };
      return { ok: false, message: `The import's project association stopped: ${(err as Error)?.message ?? String(err)}`, ...(operationId ? { operationId } : {}) };
    }
  }

  /** The refused items, each membership with what it holds now. */
  private async explain(conflicts: readonly { store: string; workspaceId: string; key: string; detail: string }[]): Promise<MembershipConflict[]> {
    const participant = membershipParticipant(() => this.now());
    const memberships = conflicts.filter((c) => c.store === 'state' && c.key.startsWith(MEMBERSHIP_PREFIX));
    let values: ItemValue[] = [];
    try {
      values = await this.deps.journal._read('Reading the conflicting memberships', (db) => participant.read(db, memberships.map((c) => ({ workspaceId: c.workspaceId, key: c.key }))));
    } catch {
      values = memberships.map(() => MEMBERSHIP_UNKNOWN_VALUE);
    }
    return conflicts.map((c) => {
      const n = memberships.indexOf(c);
      if (n < 0) return { workspaceId: c.workspaceId, key: c.key, detail: c.detail };
      return { workspaceId: c.workspaceId, key: c.key, projectId: projectOfKey(c.key), detail: `${c.detail}: ${describeMembershipValue(values[n])}` };
    });
  }

  /** Every interrupted import association awaiting Kevin's decision. */
  async awaiting(): Promise<CoordinatedInspection[]> {
    return (await this.coordinator().awaitingRecovery()).filter((i) => i.kind === IMPORT_ASSOCIATION_KIND);
  }

  /** Kevin's decision on one interrupted import association. */
  async decide(operationId: string, action: ImportAssociationAction, opts: { stagedInputSha256?: string } = {}): Promise<ImportAssociationDecision> {
    const coord = this.coordinator();
    try {
      const ins = await coord.inspect(operationId, opts.stagedInputSha256);
      if (ins.kind !== IMPORT_ASSOCIATION_KIND) return { ok: false, message: `Operation ${operationId} is not an import's project association.`, reasons: ['wrong kind'] };
      if (action === 'leave') {
        await coord.leaveUnresolved(operationId, 'the import association was left for later');
        return { ok: true, status: 'unresolved' };
      }
      const r = await coord.recover(operationId, action, { stagedInputSha256: opts.stagedInputSha256 });
      return { ok: true, status: r.status };
    } catch (err) {
      if (err instanceof RecoveryRefusedError) {
        const conflicts = await this.explain(err.conflicts);
        return { ok: false, message: err.message, reasons: err.reasons, ...(conflicts.length > 0 ? { conflicts } : {}) };
      }
      return { ok: false, message: (err as Error)?.message ?? String(err), reasons: [] };
    }
  }
}
