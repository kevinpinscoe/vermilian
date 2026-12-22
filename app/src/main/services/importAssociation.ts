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
// or the Jira project key): `{"member":true}` when the workspace holds the
// project in any folder, absent (null) when it does not. The step is
// add-only: a project the workspace already holds is not an item at all, so
// it is never written, duplicated or removed (non-exclusive membership:
// other workspaces are never read or written).
//
// Recovery is the coordinator's, unchanged: after an interruption the
// operation is settled at the next start from its records (completed when
// every step's own evidence confirms it, otherwise applied-unverified with
// its lock kept; a started step is never assumed not to have run), and
// Kevin chooses Complete, Discard or Leave unresolved. Discard moves only
// this operation's items back to their before-image, so it removes only the
// memberships this operation added; projects held before are not items and
// are never touched. A Runway row changed by anything else is reported as a
// conflict and nothing is moved. A membership item has only two values, so
// it always holds one of its images: one already at its target is accepted
// as it is. Recovery is idempotent: an item already at its target is not
// written again.
//
// Nothing here claims atomicity across stores or protection against a writer
// that ignores the workspace lock: the guarantees are the journal's (a
// recorded intent, images, locks and per-step evidence), not a transaction.
// No tracker is read or written. No Electron import, so it runs under vitest.

import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceDocument } from '../../shared/workspaceSchema';
import {
  CoordinatedOperations,
  CoordinatedStepError,
  RecoveryRefusedError,
  type CoordinatedFaults,
  type CoordinatedInspection,
  type CoordinatedStepPlan,
  type ItemValue,
  type ItemWrite,
  type RunwayParticipant,
  type StateParticipant,
} from './coordinatedOperation';
import { JournalRefusedError, type OperationJournal } from './operationJournal';
import type { OperationStatus } from './stateDb';
import type { StateStore } from './stateStore';
import { getWorkspaceIn, updateWorkspaceIn } from './workspaceStore';

export const IMPORT_ASSOCIATION_KIND = 'local.import-association';

const MEMBERSHIP_PREFIX = 'membership:';
/** A membership item's value when the workspace holds the project. */
export const MEMBER_VALUE = '{"member":true}';
/** The folder a project goes into when the workspace has none. */
const NEW_FOLDER = { id: 'folder-projects', name: 'Projects' } as const;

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

/**
 * Workspace project memberships as items, read and written inside the
 * journal's own transaction. A write edits the stored document (unknown
 * fields kept) and raises its revision once per workspace; a workspace that
 * is missing or does not parse is an error, so the step does not apply.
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
        const doc = docs.get(i.workspaceId);
        return doc && holds(doc, projectId) ? MEMBER_VALUE : null;
      });
    },
    write(db, items) {
      const at = clock().toISOString();
      const byWorkspace = new Map<string, ItemWrite[]>();
      for (const i of items) {
        projectOfKey(i.key);
        if (i.value !== null && i.value !== MEMBER_VALUE) throw new Error(`A membership item is ${MEMBER_VALUE} or absent, not ${i.value}.`);
        byWorkspace.set(i.workspaceId, [...(byWorkspace.get(i.workspaceId) ?? []), i]);
      }
      for (const [workspaceId, writes] of byWorkspace) {
        const ws = load(db, workspaceId);
        let doc = ws.document;
        for (const w of writes) doc = w.value === null ? withoutProject(doc, projectOfKey(w.key)) : withProject(doc, projectOfKey(w.key));
        if (doc === ws.document) continue;
        updateWorkspaceIn(db, ws.source, doc, at, { expectedRevision: ws.revision });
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

/** The operation's steps against the workspace as it is now. Pure. */
export function planImportAssociation(current: WorkspaceDocument, input: ImportAssociationInput): ImportAssociationPlan {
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
      writes: added.map((id) => ({ workspaceId: input.workspaceId, key: membershipItemKey(id), value: MEMBER_VALUE })),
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
    let plan: ImportAssociationPlan;
    try {
      plan = planImportAssociation(read.workspace.document, input);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    // Nothing to add and no Runway rows: there is no operation.
    if (plan.steps.length === 0) return { ok: true, operationId: null, added: [], alreadyMember: plan.alreadyMember };
    const coord = this.coordinator(plan.steps.map((s) => s.store));
    let operationId: string | undefined;
    try {
      const handle = await coord.begin({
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

  /**
   * The membership IDs the workspace holds now, in any folder (VERM-147);
   * null when it is not on this computer or is not valid.
   */
  async members(workspaceId: string): Promise<string[] | null> {
    const read = await this.deps.journal._read('Reading the workspace', (db) => getWorkspaceIn(db, workspaceId));
    if (!read?.ok) return null;
    return read.workspace.document.folders.flatMap((f) => f.projectIds);
  }

  /** Every interrupted import association awaiting Kevin's decision. */
  async awaiting(): Promise<CoordinatedInspection[]> {
    return (await this.coordinator().awaitingRecovery()).filter((i) => i.kind === IMPORT_ASSOCIATION_KIND);
  }

  /** Kevin's decision on one interrupted import association. */
  async decide(operationId: string, action: ImportAssociationAction, opts: { stagedInputSha256?: string } = {}): Promise<{ ok: true; status: OperationStatus | 'unresolved' } | { ok: false; message: string; reasons: string[] }> {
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
      if (err instanceof RecoveryRefusedError) return { ok: false, message: err.message, reasons: err.reasons };
      return { ok: false, message: (err as Error)?.message ?? String(err), reasons: [] };
    }
  }
}
