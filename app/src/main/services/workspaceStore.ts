// Machine-local workspace store (VERM-245, ADR-0015 D2–D4).
//
// Workspace configuration lives in the state database (vermilian-state.sqlite,
// VERM-175), schema v3:
//
// - `workspace`: one row per workspace. `document` is the WorkspaceDocument
//   JSON exactly as workspaceSchema.ts validates it, unknown fields included,
//   except that its dismissals are kept as rows of `workspace_dismissal`.
//   `revision` starts at 1 and rises by one with every change to the document,
//   its state or its dismissals, so a reader can tell whether anything changed.
//   `state` is `ready`, `importing`, `migrating` or `quarantined`; only `ready`
//   workspaces are shown or activated (the readers are VERM-246).
// - `quarantined_workspace`: documents that fail validation, kept for later
//   repair or import with their validation errors. Secret-shaped values are
//   redacted first: a secret never reaches the state database or its backups.
//
// Every document is validated by workspaceSchema.ts on every write and every
// read; a stored row that no longer validates is reported, never used.
// Workspace IDs are preserved as they are: new ones are `ws-` + 12 hex
// (generateWorkspaceId), and the older `workspace-default` and
// `workspace-<ms>` IDs stay, since Runway rows, filters and sorts are keyed
// by them (D3). The table refuses anything isValidWorkspaceId would. Project
// membership is non-exclusive: a project may belong to any number of
// workspaces of the same tracker kind and server (D4); its identity is
// (tracker kind, server or site identity, project ID).
//
// Writes run in the state store's queue, each in one transaction. The
// `…In(db)` functions are the same operations inside a caller's transaction
// (coordinated operations, VERM-244). Workspace locks and the application
// write gate are VERM-247's; this module does not check them.

import type { DatabaseSync } from 'node:sqlite';
import { dismissalKey, type Dismissals } from '../../shared/boardConfig';
import { normaliseServerUrl } from '../../shared/configArticle';
import { normaliseSiteUrl } from '../../shared/jiraProfile';
import type { TrackerKind } from '../../shared/tracker';
import {
  isValidWorkspaceId,
  parseWorkspaceDocument,
  redactSecretShapedText,
  redactSecretShapedValues,
  serialiseNewWorkspaceDocument,
  serialiseUpdatedWorkspaceDocument,
  textNamesCredential,
  workspaceProjectIds,
  type WorkspaceBackend,
  type WorkspaceDocument,
  type WorkspaceSource,
  type WorkspaceValidationError,
} from '../../shared/workspaceSchema';
import { WORKSPACE_STATES, workspaceLockState, type WorkspaceState } from './stateDb';
import { lockRefusal } from './applicationWriteGate';
import { mergeWorkspaceEdit, stableStringify } from '../../shared/workspaceMerge';
import { inImmediateTransaction } from './sqliteStore';
import type { StateStore } from './stateStore';

export { WORKSPACE_STATES, type WorkspaceState };

export interface StoredWorkspace {
  id: string;
  /** The validated document, dismissals included. */
  document: WorkspaceDocument;
  /** Pass to `update`: it carries the unknown fields an update writes back. */
  source: WorkspaceSource;
  revision: number;
  state: WorkspaceState;
  originOperationId: string | null;
  updatedAt: string;
}

/** A stored row whose document no longer validates. Never used as a workspace. */
export interface InvalidStoredWorkspace {
  id: string;
  revision: number;
  state: WorkspaceState;
  errors: WorkspaceValidationError[];
}

export type WorkspaceRead = { ok: true; workspace: StoredWorkspace } | { ok: false; invalid: InvalidStoredWorkspace };

export interface QuarantinedWorkspace {
  quarantineId: number;
  workspaceId: string | null;
  source: string;
  /** The document with secret-shaped values redacted. */
  document: string;
  errors: WorkspaceValidationError[];
  originOperationId: string | null;
  quarantinedAt: string;
}

export type WorkspaceStoreErrorCode = 'invalid' | 'exists' | 'not-found' | 'revision-conflict';

export class WorkspaceStoreError extends Error {
  constructor(
    readonly code: WorkspaceStoreErrorCode,
    message: string,
    readonly errors: WorkspaceValidationError[] = [],
  ) {
    super(message);
    this.name = 'WorkspaceStoreError';
  }
}

interface WorkspaceRow {
  id: string;
  document: string;
  revision: number;
  state: WorkspaceState;
  origin_operation_id: string | null;
  updated_at: string;
}

// ─── Membership identity (D4) ───────────────────────────────────────────────

/**
 * A project's identity across workspaces on this computer. `projectId` is
 * what the document records: the YouTrack project's internal ID, or (until
 * Jira re-resolution, VERM-138) the Jira project key. Names are never part
 * of it.
 */
export interface MembershipIdentity {
  trackerKind: TrackerKind;
  /** The normalised YouTrack server URL or Jira site URL. */
  server: string;
  projectId: string;
}

/** The server or site a workspace's backend points at, normalised; null when it cannot be. */
export function trackerServerIdentity(backend: WorkspaceBackend): string | null {
  const url = backend.kind === 'youtrack' ? normaliseServerUrl(backend.serverUrl) : normaliseSiteUrl(backend.siteUrl);
  return url;
}

/** Every project membership of a workspace, as identities. */
export function membershipIdentities(doc: WorkspaceDocument): MembershipIdentity[] {
  const server = trackerServerIdentity(doc.backend);
  if (!server) return [];
  return [...new Set(workspaceProjectIds(doc))].map((projectId) => ({ trackerKind: doc.backend.kind, server, projectId }));
}

export function sameMembership(a: MembershipIdentity, b: MembershipIdentity): boolean {
  return a.trackerKind === b.trackerKind && a.server === b.server && a.projectId === b.projectId;
}

// ─── Row ↔ document ─────────────────────────────────────────────────────────

/** The stored form: the serialised document without its dismissals, and the dismissals. */
function split(serialised: string): { document: string; dismissals: Dismissals } {
  const value = JSON.parse(serialised) as Record<string, unknown>;
  const dismissals = (value.dismissals ?? {}) as Dismissals;
  value.dismissals = {};
  return { document: JSON.stringify(value), dismissals };
}

function readDismissals(db: DatabaseSync, id: string): Dismissals {
  const rows = db.prepare('SELECT issue_id, dismissed_week_of FROM workspace_dismissal WHERE workspace_id = ? ORDER BY issue_id').all(id) as {
    issue_id: string;
    dismissed_week_of: string;
  }[];
  const out: Dismissals = {};
  for (const r of rows) out[dismissalKey(id, r.issue_id)] = { workspace: id, issueId: r.issue_id, dismissedWeekOf: r.dismissed_week_of };
  return out;
}

function toRead(db: DatabaseSync, row: WorkspaceRow): WorkspaceRead {
  const invalid = (errors: WorkspaceValidationError[]): WorkspaceRead => ({
    ok: false,
    invalid: { id: row.id, revision: Number(row.revision), state: row.state, errors },
  });
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(row.document) as Record<string, unknown>;
  } catch {
    return invalid([{ path: '', code: 'malformed', message: 'The stored workspace is not valid JSON.' }]);
  }
  value.dismissals = readDismissals(db, row.id);
  const parsed = parseWorkspaceDocument(value);
  if (!parsed.ok) return invalid(parsed.errors);
  if (parsed.document.workspaceId !== row.id) {
    return invalid([{ path: 'workspaceId', code: 'invalid', message: `The stored document belongs to ${parsed.document.workspaceId}, not ${row.id}.` }]);
  }
  return {
    ok: true,
    workspace: {
      id: row.id,
      document: parsed.document,
      source: parsed.source,
      revision: Number(row.revision),
      state: row.state,
      originOperationId: row.origin_operation_id,
      updatedAt: row.updated_at,
    },
  };
}

function readRow(db: DatabaseSync, id: string): WorkspaceRow | undefined {
  return db.prepare('SELECT * FROM workspace WHERE id = ?').get(id) as WorkspaceRow | undefined;
}

function requireRow(db: DatabaseSync, id: string, expectedRevision: number | undefined): WorkspaceRow {
  const row = readRow(db, id);
  if (!row) throw new WorkspaceStoreError('not-found', `There is no workspace ${id} on this computer.`);
  if (expectedRevision !== undefined && Number(row.revision) !== expectedRevision) {
    throw new WorkspaceStoreError(
      'revision-conflict',
      `Workspace ${id} changed since it was read (revision ${row.revision}, expected ${expectedRevision}). Nothing was written.`,
    );
  }
  return row;
}

function writeDismissals(db: DatabaseSync, id: string, dismissals: Dismissals): void {
  db.prepare('DELETE FROM workspace_dismissal WHERE workspace_id = ?').run(id);
  const insert = db.prepare('INSERT INTO workspace_dismissal (workspace_id, issue_id, dismissed_week_of) VALUES (?, ?, ?)');
  for (const d of Object.values(dismissals)) insert.run(id, d.issueId, d.dismissedWeekOf);
}

function stateOk(state: WorkspaceState): void {
  if (!(WORKSPACE_STATES as readonly string[]).includes(state)) throw new WorkspaceStoreError('invalid', `Unknown workspace state ${String(state)}. Nothing was written.`);
}

function serialised(build: () => string): string {
  try {
    return build();
  } catch (err) {
    throw new WorkspaceStoreError('invalid', `${(err as Error).message} Nothing was written.`);
  }
}

// ─── Operations inside a caller's transaction ───────────────────────────────

export function listWorkspacesIn(db: DatabaseSync): WorkspaceRead[] {
  return (db.prepare('SELECT * FROM workspace ORDER BY id').all() as unknown as WorkspaceRow[]).map((r) => toRead(db, r));
}

export function getWorkspaceIn(db: DatabaseSync, id: string): WorkspaceRead | null {
  const row = readRow(db, id);
  return row ? toRead(db, row) : null;
}

export interface CreateWorkspaceOptions {
  state?: WorkspaceState;
  originOperationId?: string | null;
  /** Checked inside the write's transaction (VERM-233 review); a message refuses the create. */
  check?: WorkspaceWriteCheck;
}

/**
 * A check run inside a workspace write's own transaction, after the lock check
 * and the merge, against what is stored at that moment (VERM-233 review): the
 * workspace as stored (null for a create), the document about to be written,
 * the editor's own document (what it intended, before the merge), and every
 * valid workspace on this computer as the transaction sees it. A
 * message refuses the write, and nothing is written.
 */
export type WorkspaceWriteCheck = (
  edit: { stored: WorkspaceDocument | null; merged: WorkspaceDocument; edited: WorkspaceDocument },
  all: readonly WorkspaceDocument[],
) => string | null;

/** A write refused by its WorkspaceWriteCheck; nothing was written. */
export class WorkspaceCheckRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceCheckRefusedError';
  }
}

/** Every valid workspace document in the database, as this transaction sees it. */
function validDocumentsIn(db: DatabaseSync): WorkspaceDocument[] {
  return listWorkspacesIn(db).flatMap((r) => (r.ok ? [r.workspace.document] : []));
}

/** A new workspace at revision 1. Refuses an ID already on this computer. */
export function createWorkspaceIn(db: DatabaseSync, doc: WorkspaceDocument, at: string, opts: CreateWorkspaceOptions = {}): number {
  const state = opts.state ?? 'ready';
  stateOk(state);
  if (!isValidWorkspaceId(doc.workspaceId)) throw new WorkspaceStoreError('invalid', `${String(doc.workspaceId)} is not a valid workspace ID. Nothing was written.`);
  if (readRow(db, doc.workspaceId)) throw new WorkspaceStoreError('exists', `Workspace ${doc.workspaceId} already exists on this computer. Nothing was written.`);
  const { document, dismissals } = split(serialised(() => serialiseNewWorkspaceDocument(doc)));
  db.prepare('INSERT INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(
    doc.workspaceId,
    document,
    state,
    opts.originOperationId ?? null,
    at,
  );
  writeDismissals(db, doc.workspaceId, dismissals);
  return 1;
}

/**
 * Stores a document read from elsewhere (a migration source or an import)
 * as a new workspace, keeping every field this version does not know.
 */
export function insertWorkspaceDocumentIn(db: DatabaseSync, raw: unknown, at: string, opts: CreateWorkspaceOptions = {}): { id: string; revision: number } {
  const { id, document, dismissals } = storedFormOf(raw);
  const state = opts.state ?? 'ready';
  stateOk(state);
  if (readRow(db, id)) throw new WorkspaceStoreError('exists', `Workspace ${id} already exists on this computer. Nothing was written.`);
  db.prepare('INSERT INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(
    id,
    document,
    state,
    opts.originOperationId ?? null,
    at,
  );
  writeDismissals(db, id, dismissals);
  return { id, revision: 1 };
}

/**
 * The stored form of a document read from elsewhere, exactly as
 * insertWorkspaceDocumentIn writes it: the serialised document (every field
 * this version does not know kept) without its dismissals, the dismissals,
 * and the validated document. Throws WorkspaceStoreError when it is invalid.
 */
export function storedFormOf(raw: unknown): { id: string; document: string; dismissals: Dismissals; parsed: WorkspaceDocument } {
  const parsed = parseWorkspaceDocument(raw);
  if (!parsed.ok) throw new WorkspaceStoreError('invalid', 'The workspace document is not valid. Nothing was written.', parsed.errors);
  const { document, dismissals } = split(serialised(() => serialiseUpdatedWorkspaceDocument(parsed.source, parsed.document)));
  return { id: parsed.document.workspaceId, document, dismissals, parsed: parsed.document };
}

export interface UpdateWorkspaceOptions {
  /** The revision the edit was made from; a different stored revision is a conflict. */
  expectedRevision: number;
  originOperationId?: string | null;
}

/** Writes an edited document over the stored one (unknown fields kept); returns the new revision. */
export function updateWorkspaceIn(db: DatabaseSync, source: WorkspaceSource, doc: WorkspaceDocument, at: string, opts: UpdateWorkspaceOptions): number {
  const row = requireRow(db, doc.workspaceId, opts.expectedRevision);
  const { document, dismissals } = split(serialised(() => serialiseUpdatedWorkspaceDocument(source, doc)));
  const revision = Number(row.revision) + 1;
  db.prepare('UPDATE workspace SET document = ?, revision = ?, origin_operation_id = ?, updated_at = ? WHERE id = ?').run(
    document,
    revision,
    opts.originOperationId === undefined ? row.origin_operation_id : opts.originOperationId,
    at,
    row.id,
  );
  writeDismissals(db, row.id, dismissals);
  return revision;
}

export function setWorkspaceStateIn(db: DatabaseSync, id: string, state: WorkspaceState, at: string, opts: UpdateWorkspaceOptions): number {
  stateOk(state);
  const row = requireRow(db, id, opts.expectedRevision);
  const revision = Number(row.revision) + 1;
  db.prepare('UPDATE workspace SET state = ?, revision = ?, origin_operation_id = ?, updated_at = ? WHERE id = ?').run(
    state,
    revision,
    opts.originOperationId === undefined ? row.origin_operation_id : opts.originOperationId,
    at,
    id,
  );
  return revision;
}

/** Records a "Not this week" dismissal (or replaces its week); returns the new revision. */
export function setDismissalIn(db: DatabaseSync, id: string, issueId: string, dismissedWeekOf: string, at: string): number {
  const row = requireRow(db, id, undefined);
  if (!issueId) throw new WorkspaceStoreError('invalid', 'A dismissal names its issue. Nothing was written.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dismissedWeekOf)) throw new WorkspaceStoreError('invalid', `${dismissedWeekOf} is not an ISO date. Nothing was written.`);
  db.prepare(
    'INSERT INTO workspace_dismissal (workspace_id, issue_id, dismissed_week_of) VALUES (?, ?, ?) ON CONFLICT (workspace_id, issue_id) DO UPDATE SET dismissed_week_of = excluded.dismissed_week_of',
  ).run(id, issueId, dismissedWeekOf);
  return bump(db, row, at);
}

/** Removes a dismissal; returns the new revision, or the current one when there was none. */
export function removeDismissalIn(db: DatabaseSync, id: string, issueId: string, at: string): number {
  const row = requireRow(db, id, undefined);
  const removed = Number(db.prepare('DELETE FROM workspace_dismissal WHERE workspace_id = ? AND issue_id = ?').run(id, issueId).changes);
  return removed > 0 ? bump(db, row, at) : Number(row.revision);
}

function bump(db: DatabaseSync, row: WorkspaceRow, at: string): number {
  const revision = Number(row.revision) + 1;
  db.prepare('UPDATE workspace SET revision = ?, updated_at = ? WHERE id = ?').run(revision, at, row.id);
  return revision;
}

/** Deletes a workspace and its own dismissals only. */
export function deleteWorkspaceIn(db: DatabaseSync, id: string, opts: { expectedRevision: number }): void {
  requireRow(db, id, opts.expectedRevision);
  db.prepare('DELETE FROM workspace_dismissal WHERE workspace_id = ?').run(id);
  db.prepare('DELETE FROM workspace WHERE id = ?').run(id);
}

export interface QuarantineInput {
  /** The document as found: text or an already-parsed value. */
  raw: unknown;
  /** Where it came from, e.g. `migration` or `import`. */
  source: string;
  errors: WorkspaceValidationError[];
  originOperationId?: string | null;
  /** The workspace it was stored as, when known (a salvaged row); otherwise read from the document. */
  workspaceId?: string | null;
  /** Keeps an existing quarantine record's ID (salvage). */
  quarantineId?: number;
}

/** Why a quarantined payload was left out: it could not be shown to be free of secrets. */
export const QUARANTINE_PAYLOAD_OMITTED =
  'The document was left out: it could not be shown to be free of secrets, so none of it was kept.';

export interface SanitisedQuarantine {
  workspaceId: string | null;
  /** Secret-shaped values redacted; empty when the payload was omitted. */
  document: string;
  errors: WorkspaceValidationError[];
  omitted: boolean;
}

const ERROR_CODES: readonly WorkspaceValidationError['code'][] = ['invalid', 'duplicate', 'secret', 'unsupported-schema', 'malformed'];

/**
 * What may be kept of a document that is not a valid workspace: JSON with
 * redactSecretShapedValues applied, and kept only if a second redaction
 * changes nothing; text that is not JSON with redactSecretShapedText applied,
 * and kept only if it names no credential (a value next to such a name cannot
 * be found without the JSON structure). Otherwise the payload is omitted and
 * the reason recorded. Error paths and messages are redacted too.
 */
export function sanitiseQuarantine(raw: unknown, errors: WorkspaceValidationError[], workspaceId?: string | null): SanitisedQuarantine {
  let value: unknown = raw;
  let parsedJson = true;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim());
    } catch {
      parsedJson = false;
    }
  }
  let document: string | null;
  if (parsedJson) {
    const redacted = redactSecretShapedValues(value);
    document = JSON.stringify(redactSecretShapedValues(redacted)) === JSON.stringify(redacted) ? (JSON.stringify(redacted) ?? null) : null;
  } else {
    const text = redactSecretShapedText(String(raw));
    document = textNamesCredential(text) || redactSecretShapedText(text) !== text ? null : text;
  }
  const kept = errors.map((e) => ({
    path: redactSecretShapedText(String(e.path ?? '')),
    code: ERROR_CODES.includes(e.code) ? e.code : ('invalid' as const),
    message: redactSecretShapedText(String(e.message ?? '')),
  }));
  const fromDocument = parsedJson && value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).workspaceId : undefined;
  const id = workspaceId !== undefined ? workspaceId : fromDocument;
  return {
    workspaceId: isValidWorkspaceId(id) ? id : null,
    document: document ?? '',
    errors: document === null ? [...kept, { path: '', code: 'secret', message: QUARANTINE_PAYLOAD_OMITTED }] : kept,
    omitted: document === null,
  };
}

/** Keeps an invalid document for later repair, secret-shaped values redacted (sanitiseQuarantine). Returns its quarantine ID. */
export function quarantineWorkspaceIn(db: DatabaseSync, input: QuarantineInput, at: string): number {
  const q = sanitiseQuarantine(input.raw, input.errors, input.workspaceId);
  const source = redactSecretShapedText(input.source) === input.source ? input.source : '[redacted]';
  const origin = input.originOperationId == null || redactSecretShapedText(input.originOperationId) !== input.originOperationId ? null : input.originOperationId;
  const r = db
    .prepare('INSERT INTO quarantined_workspace (quarantine_id, workspace_id, source, document, errors, origin_operation_id, quarantined_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(input.quarantineId ?? null, q.workspaceId, source || '[unknown]', q.document, JSON.stringify(q.errors), origin, at);
  return Number(r.lastInsertRowid);
}

export function listQuarantinedIn(db: DatabaseSync): QuarantinedWorkspace[] {
  return (
    db.prepare('SELECT * FROM quarantined_workspace ORDER BY quarantine_id').all() as {
      quarantine_id: number;
      workspace_id: string | null;
      source: string;
      document: string;
      errors: string;
      origin_operation_id: string | null;
      quarantined_at: string;
    }[]
  ).map((r) => ({
    quarantineId: Number(r.quarantine_id),
    workspaceId: r.workspace_id,
    source: r.source,
    document: r.document,
    errors: JSON.parse(r.errors) as WorkspaceValidationError[],
    originOperationId: r.origin_operation_id,
    quarantinedAt: r.quarantined_at,
  }));
}

// ─── The store ──────────────────────────────────────────────────────────────

/** The machine-local workspace store on this computer's state database. */
// ─── Lock check inside the write transaction (VERM-247) ─────────────────────

/**
 * Refuses (WorkspaceWriteRefusedError) a write to `id` unless the workspace is
 * known to be unlocked, read in the same transaction as the write, so no lock
 * taken after the gate's check can be missed. A lock held by `ownerOperationId`
 * is that operation's own write.
 */
export function assertWorkspaceUnlockedIn(db: DatabaseSync, id: string, ownerOperationId?: string | null): void {
  const state = workspaceLockState(db, id);
  if (state.state === 'locked' && ownerOperationId && state.operationId === ownerOperationId) return;
  const refusal = lockRefusal(state, id);
  if (refusal) throw refusal;
}

/** One workspace edit: the document it was made from (null: none) and the result. */
export interface LocalWorkspaceEdit {
  base: WorkspaceDocument | null;
  edited: WorkspaceDocument;
}

export type LocalEditResult =
  | { ok: true; revisions: Record<string, number>; unchanged: boolean }
  | { ok: false; error: string; code: 'refused' | 'not-found' | 'unavailable' | 'invalid' | 'conflict' | 'check' };

class LocalEditFailure extends Error {
  constructor(readonly result: Extract<LocalEditResult, { ok: false }>) {
    super(result.error);
  }
}

export class WorkspaceStore {
  constructor(private readonly store: StateStore) {}

  /** This installation's ID (D3): records origin only, never controls access. */
  get installationId(): string | null {
    return this.store.installationId;
  }

  private at(): string {
    return this.store.clock().toISOString();
  }

  private read<T>(purpose: string, work: (db: DatabaseSync) => T): Promise<T> {
    return this.store.run(() => work(this.store.requireJournal(purpose)));
  }

  private write<T>(purpose: string, work: (db: DatabaseSync, at: string) => T): Promise<T> {
    return this.store.run(() => {
      const db = this.store.requireJournal(purpose);
      return inImmediateTransaction(db, () => work(db, this.at()));
    });
  }

  /** A write to `ids`, refused inside its transaction unless each is unlocked. */
  private lockedWrite<T>(purpose: string, ids: readonly string[], owner: string | null | undefined, work: (db: DatabaseSync, at: string) => T): Promise<T> {
    return this.write(purpose, (db, at) => {
      for (const id of new Set(ids)) assertWorkspaceUnlockedIn(db, id, owner);
      return work(db, at);
    });
  }

  /** Every workspace row, valid or not, by ID. */
  list(): Promise<WorkspaceRead[]> {
    return this.read('Reading workspaces', listWorkspacesIn);
  }

  get(id: string): Promise<WorkspaceRead | null> {
    return this.read('Reading a workspace', (db) => getWorkspaceIn(db, id));
  }

  create(doc: WorkspaceDocument, opts: CreateWorkspaceOptions = {}): Promise<number> {
    return this.lockedWrite('Creating a workspace', [doc.workspaceId], opts.originOperationId, (db, at) => {
      const refused = opts.check?.({ stored: null, merged: doc, edited: doc }, validDocumentsIn(db)) ?? null;
      if (refused !== null) throw new WorkspaceCheckRefusedError(refused);
      return createWorkspaceIn(db, doc, at, opts);
    });
  }

  insertDocument(raw: unknown, opts: CreateWorkspaceOptions = {}): Promise<{ id: string; revision: number }> {
    return this.write('Storing a workspace', (db, at) => insertWorkspaceDocumentIn(db, raw, at, opts));
  }

  update(source: WorkspaceSource, doc: WorkspaceDocument, opts: UpdateWorkspaceOptions): Promise<number> {
    return this.lockedWrite('Saving a workspace', [doc.workspaceId], opts.originOperationId, (db, at) => updateWorkspaceIn(db, source, doc, at, opts));
  }

  setState(id: string, state: WorkspaceState, opts: UpdateWorkspaceOptions): Promise<number> {
    return this.lockedWrite('Changing a workspace state', [id], opts.originOperationId, (db, at) => setWorkspaceStateIn(db, id, state, at, opts));
  }

  setDismissal(id: string, issueId: string, dismissedWeekOf: string): Promise<number> {
    return this.lockedWrite('Recording a dismissal', [id], null, (db, at) => setDismissalIn(db, id, issueId, dismissedWeekOf, at));
  }

  removeDismissal(id: string, issueId: string): Promise<number> {
    return this.lockedWrite('Removing a dismissal', [id], null, (db, at) => removeDismissalIn(db, id, issueId, at));
  }

  delete(id: string, opts: { expectedRevision: number }): Promise<void> {
    return this.lockedWrite('Deleting a workspace', [id], null, (db) => deleteWorkspaceIn(db, id, opts));
  }

  /**
   * Edits of `ids` as ONE atomic transaction (VERM-247): each workspace is
   * lock-checked and read in it, `plan` returns the edits (or a refusal
   * message), each edit is merged into what the store holds now
   * (mergeWorkspaceEdit, as the article path does) and written with its
   * revision incremented. Any failure writes nothing. Only `ready`
   * workspaces can be edited; hidden ones are not found.
   */
  async editWorkspaces(
    ids: readonly string[],
    plan: (current: ReadonlyMap<string, WorkspaceDocument>) => LocalWorkspaceEdit[] | string,
    check?: WorkspaceWriteCheck,
  ): Promise<LocalEditResult> {
    try {
      return await this.lockedWrite('Saving workspaces', ids, null, (db, at) => {
        const stored = new Map<string, StoredWorkspace>();
        for (const id of new Set(ids)) {
          const read = getWorkspaceIn(db, id);
          if (!read || (read.ok && read.workspace.state !== 'ready')) {
            throw new LocalEditFailure({ ok: false, code: 'not-found', error: `Workspace ${id} is not on this computer. Nothing was saved.` });
          }
          if (!read.ok) {
            throw new LocalEditFailure({ ok: false, code: 'unavailable', error: `Workspace ${id} cannot be used: ${read.invalid.errors[0]?.message ?? 'it is invalid'}. Nothing was saved.` });
          }
          stored.set(id, read.workspace);
        }
        const edits = plan(new Map([...stored].map(([id, w]) => [id, w.document])));
        if (typeof edits === 'string') throw new LocalEditFailure({ ok: false, code: 'invalid', error: edits });
        const revisions: Record<string, number> = {};
        let unchanged = true;
        for (const e of edits) {
          const current = stored.get(e.edited.workspaceId);
          if (!current) {
            throw new LocalEditFailure({ ok: false, code: 'invalid', error: `The change writes to workspace ${e.edited.workspaceId}, which it did not name. Nothing was saved.` });
          }
          const merged = mergeWorkspaceEdit(e.base, e.edited, current.document);
          if (!merged.ok) {
            throw new LocalEditFailure({
              ok: false,
              code: 'conflict',
              error:
                `Workspace ${current.id} was changed meanwhile in a way that conflicts with this edit ` +
                `(${merged.conflicts.map((c) => c.path || 'workspace').join(', ')}). Nothing was saved.`,
            });
          }
          if (stableStringify(merged.document) === stableStringify(current.document)) {
            revisions[current.id] = current.revision;
            continue;
          }
          if (check) {
            // Every workspace as this transaction sees it, this edit's earlier writes included.
            const all = validDocumentsIn(db);
            const refused = check({ stored: current.document, merged: merged.document, edited: e.edited }, all);
            if (refused !== null) throw new LocalEditFailure({ ok: false, code: 'check', error: refused });
          }
          unchanged = false;
          const revision = updateWorkspaceIn(db, current.source, merged.document, at, { expectedRevision: current.revision });
          revisions[current.id] = revision;
          stored.set(current.id, { ...current, document: merged.document, revision });
        }
        return { ok: true as const, revisions, unchanged };
      });
    } catch (e) {
      if (e instanceof LocalEditFailure) return e.result;
      if (e instanceof WorkspaceStoreError) return { ok: false, code: 'invalid', error: e.message };
      if (e instanceof Error && e.name === 'WorkspaceWriteRefusedError') return { ok: false, code: 'refused', error: e.message };
      // A damaged or unavailable state database: refused, nothing written (ADR-0014 §5).
      if (e instanceof Error && e.name === 'JournalUnavailableError') return { ok: false, code: 'unavailable', error: e.message };
      throw e;
    }
  }

  quarantine(input: QuarantineInput): Promise<number> {
    return this.write('Quarantining a workspace document', (db, at) => quarantineWorkspaceIn(db, input, at));
  }

  listQuarantined(): Promise<QuarantinedWorkspace[]> {
    return this.read('Reading quarantined workspaces', listQuarantinedIn);
  }

  /** The valid workspaces (any state) that hold this project: membership is non-exclusive. */
  async workspacesWithProject(identity: MembershipIdentity): Promise<string[]> {
    const all = await this.list();
    return all
      .filter((r): r is { ok: true; workspace: StoredWorkspace } => r.ok)
      .filter((r) => membershipIdentities(r.workspace.document).some((m) => sameMembership(m, identity)))
      .map((r) => r.workspace.id);
  }
}
