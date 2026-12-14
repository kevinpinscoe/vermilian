// Coordinated local operations (VERM-244, ADR-0015 D13).
//
// An operation that changes more than one local store — the state database,
// the Runway database, a preferences file — cannot be one transaction: each
// store commits atomically on its own, and nothing commits across them. This
// module makes such an operation recoverable instead, on top of the VERM-176
// journal:
//
//   1. Intent, affected workspaces, before-images and after-images, and the
//      workspace locks, in ONE state-database transaction. Every item the
//      operation may change is recorded with its value before (NULL when it
//      is absent) and the exact value its step will write, each with its
//      SHA-256, each row checksummed. Then a verified Runway backup (when a
//      Runway step exists) and the journal's boundary backup of the state
//      database. If any of that cannot be written and verified, nothing
//      starts.
//   2. Each step is atomic and leaves its own evidence:
//        - state step: its rows and its step status, in one state transaction;
//        - Runway step: its rows and an `operation_step_marker` row, in one
//          Runway transaction (the marker proves the step applied);
//        - preference step: one atomic file replacement; proved applied when
//          the file holds the after-image values.
//   3. Locks: every affected workspace stays locked until the operation is
//      final. Write paths check the lock (VERM-176's `workspace_lock`).
//   4. Finish: completed and the locks released in one state transaction.
//   5. After an interruption, `inspect` reads every step's evidence and
//      offers only the recovery actions whose prerequisites verify:
//        - Complete: the before- and after-images verify, every store's
//          evidence can be read, the staged input (when there is one) still
//          has its recorded SHA-256, and no item holds a value the operation
//          did not write or start from;
//        - Discard: the before-images verify, every store can be read, and no
//          item holds a value the operation did not write or start from. It
//          reads only the recorded before-images, never a backup, so a backup
//          that fails verification is never restored;
//        - Leave unresolved: always. Locks stay; a finding is recorded.
//      Nothing is replayed automatically: Kevin chooses.
//   6. Compensation restores only the affected items, and only an item whose
//      current value is still the operation's after-image or before-image.
//      Any other value is a conflict: the action stops before changing that
//      step and shows the conflict. It never overwrites a change it did not
//      make.
//   7. Complete and Discard are recorded as a recovery action (with one
//      recovery step per operation step) BEFORE any of their steps runs, and
//      each recovery step leaves evidence keyed by operation, recovery action
//      and step (a Runway marker carries the action's ID). An interrupted
//      action is found at the next start, shown with its progress, and
//      continued or switched by Kevin; switching marks the old action
//      `superseded`, so its markers are never read as the new action's.
//      Every target is computed from the images and the current values, so
//      either direction works from any intermediate state.
//
// No Electron import, so it runs under vitest.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeFileAtomic } from './atomicFile';
import { JournalRefusedError, type OperationJournal } from './operationJournal';
import { operationKind } from './operationKinds';
import { exportRunwaySnapshot } from './runwaySnapshot';
import { checkIntegrity, inImmediateTransaction } from './sqliteStore';
import {
  COORDINATED_STORES,
  JournalDamageError,
  appendEventRow,
  readOperation,
  rowChecksum,
  transitionOperation,
  writeStepRow,
  type CoordinatedStore,
  type OperationStatus,
  type RecoveryKind,
  type RecoveryStatus,
} from './stateDb';
import type { StateStore } from './stateStore';

// ─── Values ─────────────────────────────────────────────────────────────────

/** Canonical JSON: object keys sorted, no whitespace. Two equal values have equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** An item's value as canonical JSON text, or null when the item is absent. */
export type ItemValue = string | null;

const ABSENT = '\u0000absent';

/** SHA-256 of an item value; the absent value has its own. */
export function valueSha256(value: ItemValue): string {
  return createHash('sha256').update(value === null ? ABSENT : `\u0000value\u0000${value}`).digest('hex');
}

function canonicalValue(value: ItemValue): ItemValue {
  if (value === null) return null;
  try {
    return canonicalJson(JSON.parse(value));
  } catch {
    throw new JournalRefusedError('invalid', `An item value is not JSON text. Nothing was written.`);
  }
}

export interface ItemRef {
  workspaceId: string;
  key: string;
}

export interface ItemWrite extends ItemRef {
  /** Canonical JSON text to write; null removes the item. */
  value: ItemValue;
}

/** Evidence context of one step: the operation's own steps use action '' . */
export interface StepContext {
  operationId: string;
  actionId: string;
  stepNo: number;
  at: string;
}

// ─── Store participants ─────────────────────────────────────────────────────

/** State-database items, read and written inside the journal's own transaction. */
export interface StateParticipant {
  read(db: DatabaseSync, items: readonly ItemRef[]): ItemValue[];
  write(db: DatabaseSync, items: readonly ItemWrite[]): void;
}

/** Runway-database items, written with their step marker in one Runway transaction. */
export interface RunwayParticipant {
  read(items: readonly ItemRef[]): ItemValue[];
  apply(ctx: StepContext, items: readonly ItemWrite[]): void;
  hasMarker(ctx: Omit<StepContext, 'at'>): boolean;
  /** Writes a verified backup of the Runway database; returns its path. */
  backup(operationId: string, now: Date): Promise<string>;
}

/** Preference items, written by one atomic file replacement. */
export interface PreferenceParticipant {
  read(items: readonly ItemRef[]): ItemValue[];
  apply(items: readonly ItemWrite[]): Promise<void>;
}

export interface Participants {
  state?: StateParticipant;
  runway?: RunwayParticipant;
  preferences?: PreferenceParticipant;
}

// Runway items: `item:<item_id>` (runway_item), `entry:<issue_id>` (runway_entry),
// `dismissal:<issue_id>` (dismissal), each scoped by workspace_id. A value is
// the row's other columns as canonical JSON.
const RUNWAY_TABLES = {
  item: { table: 'runway_item', key: 'item_id', columns: ['kind', 'position', 'depth', 'text', 'added_at', 'updated_at'] },
  entry: { table: 'runway_entry', key: 'issue_id', columns: ['focus', 'focus_rank', 'why_now', 'deferred', 'updated_at'] },
  dismissal: { table: 'dismissal', key: 'issue_id', columns: ['dismissed_week_of'] },
} as const;
type RunwayKind = keyof typeof RUNWAY_TABLES;

function runwayKey(key: string): { spec: (typeof RUNWAY_TABLES)[RunwayKind]; id: string } {
  const i = key.indexOf(':');
  const kind = key.slice(0, i) as RunwayKind;
  const spec = i > 0 ? RUNWAY_TABLES[kind] : undefined;
  if (!spec || i === key.length - 1) throw new Error(`Not a Runway item key: ${JSON.stringify(key)}`);
  return { spec, id: key.slice(i + 1) };
}

/** Every Runway item key of a workspace, for an operation that replaces its whole Runway. */
export function runwayItemKeys(db: DatabaseSync, workspaceId: string): string[] {
  const keys: string[] = [];
  for (const [kind, spec] of Object.entries(RUNWAY_TABLES)) {
    for (const r of db.prepare(`SELECT ${spec.key} AS id FROM ${spec.table} WHERE workspace_id = ? ORDER BY ${spec.key}`).all(workspaceId) as { id: string }[]) {
      keys.push(`${kind}:${r.id}`);
    }
  }
  return keys;
}

/**
 * The Runway participant over an open Runway database (schema v3). `db` is
 * called for each use, so the caller decides how the connection is held.
 */
export function runwayParticipant(db: () => DatabaseSync, backupDir: string): RunwayParticipant {
  const read = (conn: DatabaseSync, items: readonly ItemRef[]): ItemValue[] =>
    items.map(({ workspaceId, key }) => {
      const { spec, id } = runwayKey(key);
      const row = conn.prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE workspace_id = ? AND ${spec.key} = ?`).get(workspaceId, id) as
        | Record<string, unknown>
        | undefined;
      return row ? canonicalJson(Object.fromEntries(spec.columns.map((c) => [c, row[c] ?? null]))) : null;
    });
  const hasMarker = (conn: DatabaseSync, ctx: Omit<StepContext, 'at'>) =>
    conn.prepare('SELECT 1 FROM operation_step_marker WHERE operation_id = ? AND action_id = ? AND step_no = ?').get(ctx.operationId, ctx.actionId, ctx.stepNo) !== undefined;
  return {
    read: (items) => read(db(), items),
    hasMarker: (ctx) => hasMarker(db(), ctx),
    apply(ctx, items) {
      const conn = db();
      inImmediateTransaction(conn, () => {
        // The marker is checked first: a step applies at most once.
        if (hasMarker(conn, ctx)) return;
        // Remove every affected row first, then insert the targets, so rows
        // that trade positions never collide on the position index.
        for (const { workspaceId, key } of items) {
          const { spec, id } = runwayKey(key);
          conn.prepare(`DELETE FROM ${spec.table} WHERE workspace_id = ? AND ${spec.key} = ?`).run(workspaceId, id);
        }
        for (const { workspaceId, key, value } of items) {
          if (value === null) continue;
          const { spec, id } = runwayKey(key);
          const fields = JSON.parse(value) as Record<string, string | number | null>;
          const cols = ['workspace_id', spec.key, ...spec.columns];
          conn
            .prepare(`INSERT INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
            .run(workspaceId, id, ...spec.columns.map((c) => fields[c] ?? null));
        }
        conn.prepare('INSERT INTO operation_step_marker (operation_id, action_id, step_no, applied_at) VALUES (?, ?, ?, ?)').run(ctx.operationId, ctx.actionId, ctx.stepNo, ctx.at);
      });
    },
    async backup(operationId, now) {
      const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      // Named unlike the pre-import backups, so their retention never removes it.
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const path = join(backupDir, `runway-operation-${operationId}-${stamp}.sqlite`);
      await exportRunwaySnapshot(db(), path);
      return path;
    },
  };
}

/**
 * The preference participant over a JSON object file: an item is one
 * top-level key. Missing file means every item is absent. Written by one
 * atomic replacement.
 */
export function jsonFilePreferenceParticipant(file: string): PreferenceParticipant {
  const load = (): Record<string, unknown> => {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
    return parsed as Record<string, unknown>;
  };
  return {
    read(items) {
      const obj = load();
      return items.map(({ key }) => (Object.hasOwn(obj, key) ? canonicalJson(obj[key]) : null));
    },
    async apply(items) {
      const obj = load();
      for (const { key, value } of items) {
        if (value === null) delete obj[key];
        else obj[key] = JSON.parse(value) as unknown;
      }
      await writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`);
    },
  };
}

// ─── Records ────────────────────────────────────────────────────────────────

interface ImageRow {
  operation_id: string;
  step_no: number;
  store: CoordinatedStore;
  workspace_id: string;
  item_key: string;
  before_value: string | null;
  before_sha256: string;
  after_value: string | null;
  after_sha256: string;
}

interface ActionRow {
  action_id: string;
  operation_id: string;
  kind: RecoveryKind;
  status: RecoveryStatus;
  created_at: string;
  updated_at: string;
  note: string | null;
}

interface RecoveryStepRow {
  action_id: string;
  operation_id: string;
  step_no: number;
  status: 'planned' | 'applied';
  updated_at: string;
}

type Row = Record<string, unknown>;

function insert(db: DatabaseSync, table: 'operation_image' | 'operation_backup' | 'recovery_action' | 'recovery_step', row: Row): void {
  const cols = [...Object.keys(row), 'checksum'];
  const values = { ...row, checksum: rowChecksum(table, row) } as Row;
  db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
    ...cols.map((c) => (values[c] ?? null) as string | number | null),
  );
}

function verified<T>(table: 'operation_image' | 'operation_backup' | 'recovery_action' | 'recovery_step', rows: Row[]): T[] {
  for (const r of rows) {
    if (r.checksum !== rowChecksum(table, r)) throw new JournalDamageError(`${table} row fails its checksum`);
  }
  return rows.map((r) => ({ ...r, ...(r.step_no !== undefined ? { step_no: Number(r.step_no) } : {}) })) as T[];
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ─── Plans, inspections and errors ──────────────────────────────────────────

export interface CoordinatedStepPlan {
  store: CoordinatedStore;
  description: string;
  writes: ItemWrite[];
}

export interface CoordinatedBeginInput {
  kind: string;
  /** Every workspace the operation may change; each is locked until it is final. */
  workspaceIds: string[];
  /** What the operation does, for the journal (no credential). */
  change: unknown;
  /** SHA-256 of the staged input (an import file), checked again before Complete. */
  stagedInputSha256?: string;
  steps: CoordinatedStepPlan[];
}

export type CoordinatedFaultPoint = 'before-apply' | 'after-apply' | 'recovery-recorded' | 'recovery-before-apply' | 'recovery-after-apply' | 'recovery-before-final';
export type CoordinatedFaults = Partial<Record<CoordinatedFaultPoint, (ctx: { operationId: string; stepNo?: number; actionId?: string }) => void>>;

export interface StepEvidence {
  stepNo: number;
  store: CoordinatedStore;
  description: string;
  /** Whether the step applied, from its own evidence; null when the evidence cannot be read. */
  applied: boolean | null;
  evidence: string;
}

export interface ItemConflict {
  stepNo: number;
  store: CoordinatedStore;
  workspaceId: string;
  key: string;
  detail: string;
}

export interface RecoveryOption {
  offered: boolean;
  /** Why it is not offered (empty when it is). */
  reasons: string[];
}

export interface CoordinatedInspection {
  operationId: string;
  kind: string;
  status: OperationStatus;
  workspaces: string[];
  steps: StepEvidence[];
  /** Problems with the recorded images (checksums, SHA-256); empty when they verify. */
  imageProblems: string[];
  backups: { store: CoordinatedStore; name: string; ok: boolean; problem?: string }[];
  conflicts: ItemConflict[];
  /** An unfinished recovery action and its progress. */
  unfinishedAction: { actionId: string; kind: RecoveryKind; appliedSteps: number[] } | null;
  options: { complete: RecoveryOption; discard: RecoveryOption; leaveUnresolved: RecoveryOption };
}

export class CoordinatedStepError extends Error {
  constructor(
    message: string,
    readonly operationId: string,
    readonly status: OperationStatus,
  ) {
    super(message);
    this.name = 'CoordinatedStepError';
  }
}

export class RecoveryRefusedError extends Error {
  constructor(
    message: string,
    readonly reasons: string[],
    readonly conflicts: ItemConflict[] = [],
  ) {
    super(message);
    this.name = 'RecoveryRefusedError';
  }
}

const RECOVERABLE: readonly OperationStatus[] = ['applied-unverified', 'unresolved'];

// ─── The coordinator ────────────────────────────────────────────────────────

export interface CoordinatedOperationsOptions {
  faults?: CoordinatedFaults;
}

export class CoordinatedOperations {
  constructor(
    private readonly journal: OperationJournal,
    private readonly store: StateStore,
    private readonly participants: Participants,
    private readonly opts: CoordinatedOperationsOptions = {},
  ) {}

  private fault(point: CoordinatedFaultPoint, ctx: { operationId: string; stepNo?: number; actionId?: string }): void {
    this.opts.faults?.[point]?.(ctx);
  }

  private participant(store: CoordinatedStore): void {
    if (!this.participants[store]) throw new JournalRefusedError('invalid', `No ${store} participant is available for this operation. Nothing was written.`);
  }

  private readValues(db: DatabaseSync | null, store: CoordinatedStore, items: readonly ItemRef[]): ItemValue[] {
    if (items.length === 0) return [];
    if (store === 'state') {
      if (!db) throw new Error('state items are read inside a state transaction');
      return this.participants.state!.read(db, items);
    }
    if (store === 'runway') return this.participants.runway!.read(items);
    return this.participants.preferences!.read(items);
  }

  /**
   * Records the operation (intent, images, locks), protects it with a
   * verified Runway backup and the state boundary backup, and returns the
   * handle its steps run through. Rejects with JournalRefusedError, having
   * changed no store, when it cannot start.
   */
  async begin(input: CoordinatedBeginInput): Promise<CoordinatedHandle> {
    const spec = operationKind(input.kind);
    if (!spec?.coordinated) throw new JournalRefusedError('unknown-kind', `${input.kind} is not a coordinated local operation kind. Nothing was written.`);
    const workspaces = [...new Set(input.workspaceIds)];
    if (workspaces.length === 0) throw new JournalRefusedError('invalid', 'A coordinated operation names the workspaces it affects. Nothing was written.');
    if (input.steps.length === 0) throw new JournalRefusedError('invalid', 'A coordinated operation needs at least one step. Nothing was written.');
    const seen = new Set<string>();
    const steps = input.steps.map((step) => {
      if (!(COORDINATED_STORES as readonly string[]).includes(step.store)) throw new JournalRefusedError('invalid', `Unknown store ${String(step.store)}. Nothing was written.`);
      this.participant(step.store);
      const writes = step.writes.map((w) => {
        if (!workspaces.includes(w.workspaceId)) throw new JournalRefusedError('invalid', `Step "${step.description}" writes to workspace ${w.workspaceId}, which the operation does not lock. Nothing was written.`);
        if (!w.key) throw new JournalRefusedError('invalid', 'An item key is empty. Nothing was written.');
        const id = `${step.store}\u0000${w.workspaceId}\u0000${w.key}`;
        if (seen.has(id)) throw new JournalRefusedError('invalid', `Item ${w.key} of workspace ${w.workspaceId} is written by more than one step. Nothing was written.`);
        seen.add(id);
        return { workspaceId: w.workspaceId, key: w.key, value: canonicalValue(w.value) };
      });
      return { ...step, writes };
    });
    const runway = steps.some((s) => s.store === 'runway');

    const handle = await this.journal.begin({
      kind: input.kind,
      workspaceIds: workspaces,
      trackerContext: null,
      baseState: null,
      change: { change: input.change ?? null, stagedInputSha256: input.stagedInputSha256 ?? null, stores: steps.map((s) => s.store) },
      steps: steps.map((s) => `${s.store}: ${s.description}`),
      withinIntent: (db, operationId) => {
        // The before-images are read inside the transaction that takes the locks.
        steps.forEach((step, i) => {
          const before = this.readValues(db, step.store, step.writes);
          step.writes.forEach((w, j) => {
            const b = before[j] === null ? null : canonicalJson(JSON.parse(before[j] as string));
            insert(db, 'operation_image', {
              operation_id: operationId,
              step_no: i + 1,
              store: step.store,
              workspace_id: w.workspaceId,
              item_key: w.key,
              before_value: b,
              before_sha256: valueSha256(b),
              after_value: w.value,
              after_sha256: valueSha256(w.value),
            });
          });
        });
      },
      protect: runway
        ? async (operationId) => {
            const path = await this.participants.runway!.backup(operationId, this.store.clock());
            const sha256 = sha256File(path);
            await this.journal._write('Recording the Runway backup', (db, at) => {
              insert(db, 'operation_backup', { operation_id: operationId, store: 'runway', name: path, sha256, recorded_at: at });
            });
          }
        : undefined,
    });
    return new CoordinatedHandle(this, handle, steps);
  }

  /** @internal */
  _fault(point: CoordinatedFaultPoint, ctx: { operationId: string; stepNo?: number; actionId?: string }): void {
    this.fault(point, ctx);
  }

  /** @internal */
  _participants(): Participants {
    return this.participants;
  }

  /** @internal */
  _journal(): OperationJournal {
    return this.journal;
  }

  /** @internal */
  _clock(): string {
    return this.store.clock().toISOString();
  }

  /** Every coordinated operation awaiting Kevin's decision, oldest first. */
  async awaitingRecovery(): Promise<CoordinatedInspection[]> {
    const ops = await this.journal.list(['pending', 'applying', 'applied-unverified', 'unresolved']);
    const out: CoordinatedInspection[] = [];
    for (const op of ops) {
      if (!operationKind(op.kind)?.coordinated) continue;
      if (op.installationId !== this.store.installationId) continue;
      out.push(await this.inspect(op.operationId));
    }
    return out;
  }

  /**
   * Reads an operation's records and every step's evidence, and decides
   * which recovery actions are offered. `stagedInputSha256` is the staged
   * input's current SHA-256, when the operation recorded one.
   */
  async inspect(operationId: string, stagedInputSha256?: string): Promise<CoordinatedInspection> {
    const records = await this.journal._read('Reading a coordinated operation', (db) => {
      const r = readOperation(db, operationId);
      if (!r) throw new RecoveryRefusedError(`There is no operation ${operationId}.`, ['no such operation']);
      const imageProblems: string[] = [];
      let images: ImageRow[] = [];
      try {
        images = verified<ImageRow>('operation_image', db.prepare('SELECT * FROM operation_image WHERE operation_id = ? ORDER BY step_no, store, workspace_id, item_key').all(operationId) as Row[]);
      } catch (err) {
        imageProblems.push((err as Error).message);
      }
      for (const i of images) {
        if (valueSha256(i.before_value) !== i.before_sha256) imageProblems.push(`the before-image of ${i.item_key} (${i.workspace_id}) fails its SHA-256`);
        if (valueSha256(i.after_value) !== i.after_sha256) imageProblems.push(`the after-image of ${i.item_key} (${i.workspace_id}) fails its SHA-256`);
      }
      const backups = verified<{ store: CoordinatedStore; name: string; sha256: string }>('operation_backup', db.prepare('SELECT * FROM operation_backup WHERE operation_id = ?').all(operationId) as Row[]);
      const actions = verified<ActionRow>('recovery_action', db.prepare('SELECT * FROM recovery_action WHERE operation_id = ? ORDER BY created_at, action_id').all(operationId) as Row[]);
      const running = actions.find((a) => a.status === 'running') ?? null;
      const recoverySteps = running
        ? verified<RecoveryStepRow>('recovery_step', db.prepare('SELECT * FROM recovery_step WHERE action_id = ? ORDER BY step_no').all(running.action_id) as Row[])
        : [];
      // The state store's current values are read here, in the same read.
      const stateValues = new Map<string, ItemValue>();
      const stateItems = images.filter((i) => i.store === 'state');
      if (stateItems.length > 0 && this.participants.state) {
        const values = this.participants.state.read(db, stateItems.map((i) => ({ workspaceId: i.workspace_id, key: i.item_key })));
        stateItems.forEach((i, n) => stateValues.set(`${i.workspace_id}\u0000${i.item_key}`, values[n]));
      }
      return { r, images, imageProblems, backups, running, recoverySteps, stateValues };
    });
    const { r, images, imageProblems, backups, running, recoverySteps, stateValues } = records;
    const intent = r.operation.intent ? (JSON.parse(r.operation.intent) as { workspaces?: string[]; change?: { stagedInputSha256?: string | null } }) : null;
    const stores = r.steps.map((s) => s.description.slice(0, s.description.indexOf(':')) as CoordinatedStore);

    // Current values of every imaged item, per store; null map when a store cannot be read.
    const current = new Map<string, ItemValue>();
    const unreadable: string[] = [];
    for (const store of COORDINATED_STORES) {
      const items = images.filter((i) => i.store === store);
      if (items.length === 0) continue;
      if (!this.participants[store]) {
        unreadable.push(`no ${store} participant is available`);
        continue;
      }
      try {
        if (store === 'state') {
          for (const i of items) current.set(`state\u0000${i.workspace_id}\u0000${i.item_key}`, stateValues.get(`${i.workspace_id}\u0000${i.item_key}`) ?? null);
        } else {
          const values = this.readValues(null, store, items.map((i) => ({ workspaceId: i.workspace_id, key: i.item_key })));
          items.forEach((i, n) => current.set(`${store}\u0000${i.workspace_id}\u0000${i.item_key}`, values[n]));
        }
      } catch (err) {
        unreadable.push(`the ${store} store cannot be read: ${(err as Error).message}`);
      }
    }
    const valueOf = (i: ImageRow): ItemValue | undefined => current.get(`${i.store}\u0000${i.workspace_id}\u0000${i.item_key}`);

    // Each step's evidence.
    const steps: StepEvidence[] = r.steps.map((s, n) => {
      const stepNo = Number(s.step_no);
      const store = stores[n];
      const description = s.description.slice(s.description.indexOf(':') + 2);
      const items = images.filter((i) => i.step_no === stepNo);
      try {
        if (store === 'state') {
          const applied = s.status === 'succeeded';
          return { stepNo, store, description, applied, evidence: `step status ${s.status}` };
        }
        if (store === 'runway') {
          if (!this.participants.runway) return { stepNo, store, description, applied: null, evidence: 'no Runway participant' };
          const applied = this.participants.runway.hasMarker({ operationId, actionId: '', stepNo });
          return { stepNo, store, description, applied, evidence: applied ? 'Runway step marker present' : 'no Runway step marker' };
        }
        if (items.some((i) => valueOf(i) === undefined)) return { stepNo, store, description, applied: null, evidence: 'the preferences cannot be read' };
        const applied = items.every((i) => valueOf(i) === i.after_value);
        return { stepNo, store, description, applied, evidence: applied ? 'preference values equal the after-image' : 'preference values differ from the after-image' };
      } catch (err) {
        return { stepNo, store, description, applied: null, evidence: `evidence cannot be read: ${(err as Error).message}` };
      }
    });

    // An item holding neither image was changed by something else.
    const conflicts: ItemConflict[] = [];
    for (const i of images) {
      const v = valueOf(i);
      if (v === undefined) continue;
      if (v !== i.before_value && v !== i.after_value) {
        conflicts.push({ stepNo: i.step_no, store: i.store, workspaceId: i.workspace_id, key: i.item_key, detail: 'changed since the operation: it holds neither its before-image nor its after-image' });
      }
    }

    const backupChecks = backups.map((b) => {
      try {
        if (!existsSync(b.name) || !statSync(b.name).isFile()) return { store: b.store, name: b.name, ok: false, problem: 'missing' };
        if (sha256File(b.name) !== b.sha256) return { store: b.store, name: b.name, ok: false, problem: 'SHA-256 differs from the recorded one' };
        const copy = new DatabaseSync(b.name, { readOnly: true });
        try {
          const integrity = checkIntegrity(copy, 'full');
          if (!integrity.ok) return { store: b.store, name: b.name, ok: false, problem: `integrity_check failed: ${integrity.messages[0] ?? ''}` };
        } finally {
          copy.close();
        }
        return { store: b.store, name: b.name, ok: true };
      } catch (err) {
        return { store: b.store, name: b.name, ok: false, problem: (err as Error).message };
      }
    });

    const common: string[] = [];
    if (!RECOVERABLE.includes(r.operation.status)) common.push(`the operation is ${r.operation.status}; only an interrupted operation is recovered`);
    if (r.operation.installation_id !== this.store.installationId) common.push('the operation came from another installation (quarantined)');
    if (imageProblems.length > 0) common.push(`its recorded images do not verify (${imageProblems.join('; ')})`);
    if (unreadable.length > 0) common.push(...unreadable);
    if (steps.some((s) => s.applied === null)) common.push('the evidence of some steps cannot be read');
    if (conflicts.length > 0) common.push(`${conflicts.length} item(s) were changed by something other than this operation`);

    const completeReasons = [...common];
    const recordedSha = intent?.change?.stagedInputSha256 ?? null;
    if (recordedSha && stagedInputSha256 !== recordedSha) completeReasons.push('the staged input no longer matches its recorded SHA-256');

    return {
      operationId,
      kind: r.operation.kind,
      status: r.operation.status,
      workspaces: intent?.workspaces ?? [],
      steps,
      imageProblems,
      backups: backupChecks,
      conflicts,
      unfinishedAction: running ? { actionId: running.action_id, kind: running.kind, appliedSteps: recoverySteps.filter((s) => s.status === 'applied').map((s) => s.step_no) } : null,
      options: {
        complete: { offered: completeReasons.length === 0, reasons: completeReasons },
        discard: { offered: common.length === 0, reasons: common },
        leaveUnresolved: { offered: true, reasons: [] },
      },
    };
  }

  /**
   * Runs Kevin's Complete or Discard. The choice is committed as a recovery
   * action before any of its steps runs; an unfinished action of the same
   * kind is continued (only the steps without evidence run), one of the other
   * kind is marked superseded. Every item is moved from the image it holds
   * to the target image; an item holding neither stops the action before
   * that step changes anything.
   */
  async recover(operationId: string, kind: RecoveryKind, options: { stagedInputSha256?: string } = {}): Promise<{ actionId: string; status: OperationStatus }> {
    const inspection = await this.inspect(operationId, options.stagedInputSha256);
    const option = kind === 'complete' ? inspection.options.complete : inspection.options.discard;
    if (!option.offered) {
      throw new RecoveryRefusedError(`${kind === 'complete' ? 'Complete' : 'Discard'} is not available for operation ${operationId}: ${option.reasons.join('; ')}.`, option.reasons, inspection.conflicts);
    }

    // Record the choice before any step runs.
    const actionId = await this.journal._write('Recording a recovery action', (db, at) => {
      const actions = verified<ActionRow>('recovery_action', db.prepare("SELECT * FROM recovery_action WHERE operation_id = ? AND status = 'running'").all(operationId) as Row[]);
      const status = readOperation(db, operationId)?.operation.status ?? 'unresolved';
      for (const a of actions) {
        if (a.kind === kind) {
          appendEventRow(db, { operation_id: operationId, at, from_status: status, to_status: status, note: `recovery: ${kind} ${a.action_id} continued` });
          return a.action_id;
        }
        insert(db, 'recovery_action', { ...a, status: 'superseded', updated_at: at, note: `superseded by ${kind}` });
        appendEventRow(db, { operation_id: operationId, at, from_status: status, to_status: status, note: `recovery: ${a.kind} ${a.action_id} superseded by ${kind}` });
      }
      const id = randomUUID();
      insert(db, 'recovery_action', { action_id: id, operation_id: operationId, kind, status: 'running', created_at: at, updated_at: at, note: null });
      for (const s of inspection.steps) insert(db, 'recovery_step', { action_id: id, operation_id: operationId, step_no: s.stepNo, status: 'planned', updated_at: at });
      appendEventRow(db, { operation_id: operationId, at, from_status: status, to_status: status, note: `recovery: ${kind} ${id} chosen` });
      return id;
    });
    this.fault('recovery-recorded', { operationId, actionId });

    const images = await this.journal._read('Reading the images', (db) =>
      verified<ImageRow>('operation_image', db.prepare('SELECT * FROM operation_image WHERE operation_id = ? ORDER BY step_no, store, workspace_id, item_key').all(operationId) as Row[]),
    );
    const order = kind === 'discard' ? [...inspection.steps].reverse() : inspection.steps;
    for (const step of order) {
      await this.recoverStep(operationId, actionId, kind, step, images.filter((i) => i.step_no === step.stepNo));
    }

    this.fault('recovery-before-final', { operationId, actionId });
    const status: OperationStatus = kind === 'complete' ? 'completed' : 'failed';
    await this.journal._write('Finishing a recovery action', (db, at) => {
      const a = verified<ActionRow>('recovery_action', db.prepare('SELECT * FROM recovery_action WHERE action_id = ?').all(actionId) as Row[])[0];
      insert(db, 'recovery_action', { ...a, status: 'completed', updated_at: at });
      transitionOperation(
        db,
        operationId,
        status,
        at,
        kind === 'complete'
          ? `completed by recovery action ${actionId}: every step's after-image is in place`
          : `discarded by recovery action ${actionId}: every affected item is back at its before-image`,
      );
      db.prepare('DELETE FROM workspace_lock WHERE operation_id = ?').run(operationId);
    });
    return { actionId, status };
  }

  private async recoverStep(operationId: string, actionId: string, kind: RecoveryKind, step: StepEvidence, images: ImageRow[]): Promise<void> {
    const stepNo = step.stepNo;
    const done = await this.journal._read('Reading recovery progress', (db) => {
      const row = verified<RecoveryStepRow>('recovery_step', db.prepare('SELECT * FROM recovery_step WHERE action_id = ? AND step_no = ?').all(actionId, stepNo) as Row[])[0];
      return row?.status === 'applied';
    });
    if (done) return;
    if (step.store === 'runway' && this.participants.runway!.hasMarker({ operationId, actionId, stepNo })) {
      // Applied before an interruption; only its state record is missing.
      await this.markRecoveryStep(actionId, stepNo);
      return;
    }

    // From the image each item holds, to the target image.
    const targetOf = (i: ImageRow) => (kind === 'complete' ? i.after_value : i.before_value);
    const otherOf = (i: ImageRow) => (kind === 'complete' ? i.before_value : i.after_value);
    const plan = (db: DatabaseSync | null): ItemWrite[] => {
      const refs = images.map((i) => ({ workspaceId: i.workspace_id, key: i.item_key }));
      const values = this.readValues(db, step.store, refs);
      const writes: ItemWrite[] = [];
      const conflicts: ItemConflict[] = [];
      images.forEach((i, n) => {
        if (values[n] === targetOf(i)) return;
        if (values[n] === otherOf(i)) writes.push({ workspaceId: i.workspace_id, key: i.item_key, value: targetOf(i) });
        else conflicts.push({ stepNo, store: i.store, workspaceId: i.workspace_id, key: i.item_key, detail: 'changed since the operation: it holds neither its before-image nor its after-image' });
      });
      if (conflicts.length > 0) {
        throw new RecoveryRefusedError(`${kind === 'complete' ? 'Complete' : 'Discard'} stopped before step ${stepNo}: ${conflicts.length} item(s) were changed by something else. Nothing in that step was changed.`, ['conflict'], conflicts);
      }
      return writes;
    };

    this.fault('recovery-before-apply', { operationId, stepNo, actionId });
    if (step.store === 'state') {
      // Rows and the recovery step's evidence in one state transaction.
      await this.journal._write('Applying a recovery step', (db, at) => {
        const writes = plan(db);
        this.participants.state!.write(db, writes);
        insert(db, 'recovery_step', { action_id: actionId, operation_id: operationId, step_no: stepNo, status: 'applied', updated_at: at });
      });
      this.fault('recovery-after-apply', { operationId, stepNo, actionId });
      return;
    }
    const writes = plan(null);
    if (step.store === 'runway') {
      this.participants.runway!.apply({ operationId, actionId, stepNo, at: this._clock() }, writes);
    } else if (writes.length > 0) {
      await this.participants.preferences!.apply(writes);
    }
    this.fault('recovery-after-apply', { operationId, stepNo, actionId });
    await this.markRecoveryStep(actionId, stepNo);
  }

  private async markRecoveryStep(actionId: string, stepNo: number): Promise<void> {
    await this.journal._write('Recording a recovery step', (db, at) => {
      const row = verified<RecoveryStepRow>('recovery_step', db.prepare('SELECT * FROM recovery_step WHERE action_id = ? AND step_no = ?').all(actionId, stepNo) as Row[])[0];
      if (!row) throw new Error(`Recovery action ${actionId} has no step ${stepNo}`);
      insert(db, 'recovery_step', { ...row, status: 'applied', updated_at: at });
    });
  }

  /**
   * Kevin's Leave unresolved: the operation is recorded unresolved, its
   * locks stay, and a finding names it (VERM-187 reads findings).
   */
  async leaveUnresolved(operationId: string, detail: string): Promise<void> {
    const inspection = await this.inspect(operationId);
    if (!RECOVERABLE.includes(inspection.status)) {
      throw new RecoveryRefusedError(`Operation ${operationId} is ${inspection.status}; only an interrupted operation is left unresolved.`, ['not interrupted']);
    }
    await this.journal._write('Leaving an operation unresolved', (db, at) => {
      const reason = inspection.conflicts.length > 0 ? 'conflict' : 'unavailable';
      if (inspection.status !== 'unresolved') transitionOperation(db, operationId, 'unresolved', at, `left unresolved by Kevin: ${detail}`, reason);
      else appendEventRow(db, { operation_id: operationId, at, from_status: 'unresolved', to_status: 'unresolved', note: `left unresolved by Kevin: ${detail}` });
      db.prepare(
        `INSERT INTO finding (finding_id, check_id, severity, subject, detail, first_seen_at, last_run_id, resolved_at)
         VALUES (?, 'coordinated-operation', 'error', ?, ?, ?, NULL, NULL)
         ON CONFLICT (finding_id) DO UPDATE SET detail = excluded.detail, resolved_at = NULL`,
      ).run(`coordinated-operation:${operationId}`, operationId, `${inspection.kind} left unresolved; workspaces ${inspection.workspaces.join(', ')} stay locked. ${detail}`, at);
    });
  }
}

/** Runs one coordinated operation's steps. */
export class CoordinatedHandle {
  constructor(
    private readonly coord: CoordinatedOperations,
    private readonly handle: import('./operationJournal').OperationHandle,
    private readonly steps: CoordinatedStepPlan[],
  ) {}

  get operationId(): string {
    return this.handle.operationId;
  }

  /**
   * Applies every step in order, then finishes the operation. A step that
   * fails is rolled back by its own store; the operation is then `failed`
   * (nothing applied) or `applied-unverified` with its locks kept, for
   * Kevin's recovery decision. Never retried.
   */
  async run(): Promise<{ operationId: string; status: OperationStatus }> {
    for (let i = 0; i < this.steps.length; i++) await this.runStep(i + 1);
    const result = await this.handle.finish();
    return { operationId: this.operationId, status: result.status };
  }

  private async runStep(stepNo: number): Promise<void> {
    const step = this.steps[stepNo - 1];
    const operationId = this.operationId;
    const p = this.coord._participants();
    const journal = this.coord._journal();
    await this.handle.startStep(stepNo);
    this.coord._fault('before-apply', { operationId, stepNo });
    try {
      if (step.store === 'state') {
        // Rows and the step's status in one state transaction.
        await journal._write('Applying a state step', (db, at) => {
          p.state!.write(db, step.writes);
          const r = readOperation(db, operationId);
          const row = r?.steps.find((s) => Number(s.step_no) === stepNo);
          if (!row) throw new Error(`Operation ${operationId} has no step ${stepNo}`);
          writeStepRow(db, { ...row, step_no: stepNo, status: 'succeeded', outcome: JSON.stringify({ evidence: 'state rows and step status committed together' }), updated_at: at });
        });
      } else if (step.store === 'runway') {
        p.runway!.apply({ operationId, actionId: '', stepNo, at: this.coord._clock() }, step.writes);
      } else {
        await p.preferences!.apply(step.writes);
      }
    } catch (err) {
      // The store rolled the step back: it did not apply.
      await this.handle.recordOutcome(stepNo, 'rejected', { message: (err as Error)?.message ?? String(err) });
      const result = await this.handle.finish();
      throw new CoordinatedStepError(`Step ${stepNo} (${step.store}: ${step.description}) did not apply: ${(err as Error)?.message ?? String(err)}`, operationId, result.status);
    }
    this.coord._fault('after-apply', { operationId, stepNo });
    if (step.store !== 'state') {
      await this.handle.recordOutcome(stepNo, 'succeeded', { evidence: step.store === 'runway' ? 'Runway step marker' : 'preference values' });
    }
  }
}
