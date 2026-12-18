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
  /** A preset operation ID (a fresh UUID), when a step's values must name it (VERM-252). */
  operationId?: string;
}

/**
 * An owner's hooks into a run or a Complete (VERM-252). `beforeStep` runs
 * before a step changes anything (a throw stops there: the operation keeps
 * its locks for recovery). `withinCompletion` runs inside the one state
 * transaction that marks the operation completed and releases its locks; a
 * throw writes nothing, and the operation stays unfinished.
 */
export interface CoordinatedHooks {
  beforeStep?: (stepNo: number) => void | Promise<void>;
  withinCompletion?: (db: DatabaseSync, at: string) => void;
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
  /**
   * Set only once every local write path refuses a locked workspace (the
   * application write gate, VERM-247). Until then `begin` refuses: an
   * operation whose locks other writes could ignore cannot be recovered
   * safely. Recovery of recorded operations is never gated.
   *
   * I4b integration requirements (VERM-247):
   * - An operation and its recovery run inside the application write gate's
   *   `exclusive` turn, taken before the state store's queue (gate first,
   *   queue second), the same exclusion database recovery uses.
   * - Restoring an older settings file (settings recovery, which may run
   *   while lock information is unavailable) must not let an interrupted
   *   operation complete or be discarded on its markers alone: the actual
   *   preference images are revalidated before recovery completes or any
   *   lock is released, and a conflicting image keeps the affected locks
   *   and is reported for resolution.
   */
  writeGateEnforced?: boolean;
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
    if (!this.opts.writeGateEnforced) {
      throw new JournalRefusedError('invalid', 'Coordinated local operations are not enabled until every local write path enforces workspace locks (the application write gate). Nothing was written.');
    }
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
      operationId: input.operationId,
      kind: input.kind,
      workspaceIds: workspaces,
      trackerContext: null,
      baseState: null,
      change: {
        change: input.change ?? null,
        stagedInputSha256: input.stagedInputSha256 ?? null,
        stores: steps.map((s) => s.store),
        // Every image the intent writes, so a missing or extra record is detected.
        manifest: manifestOf(steps.flatMap((step, i) => step.writes.map((w): ManifestItem => [i + 1, step.store, w.workspaceId, w.key]))),
      },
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
      imageProblems.push(...imageValueProblems(images));
      if (imageProblems.length === 0) imageProblems.push(...manifestProblems(r.operation.intent, images));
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
   * Runs Kevin's Complete or Discard. Recovery actions are serialized: one
   * Complete, Discard or Leave unresolved runs at a time against this state
   * store, from its first read to its last write. The choice is committed as
   * a recovery action before any of its steps runs; an unfinished action of
   * the same kind is continued, one of the other kind is marked superseded.
   * Before each step and before finishing, the action must still be the
   * running one. Every item is moved from the image it holds to the target
   * image; an item holding neither stops the action before that step changes
   * anything. A step recorded as applied is accepted only when its items
   * hold the target image, and the locks are released only after every item
   * of every store is verified at its target image, in the transaction that
   * releases them (state items) or immediately before it (others, which the
   * locks and the serialization keep unchanged).
   */
  recover(operationId: string, kind: RecoveryKind, options: { stagedInputSha256?: string; hooks?: CoordinatedHooks } = {}): Promise<{ actionId: string; status: OperationStatus }> {
    return this.serial(() => this.recoverSerialized(operationId, kind, options));
  }

  /** Runs `work` after every recovery action already queued on this state store. Never nested. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const previous = recoveryQueues.get(this.store) ?? Promise.resolve();
    const next = previous.then(work, work);
    recoveryQueues.set(
      this.store,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private async recoverSerialized(operationId: string, kind: RecoveryKind, options: { stagedInputSha256?: string; hooks?: CoordinatedHooks }): Promise<{ actionId: string; status: OperationStatus }> {
    const label = kind === 'complete' ? 'Complete' : 'Discard';
    const inspection = await this.inspect(operationId, options.stagedInputSha256);
    const option = kind === 'complete' ? inspection.options.complete : inspection.options.discard;
    if (!option.offered) {
      throw new RecoveryRefusedError(`${label} is not available for operation ${operationId}: ${option.reasons.join('; ')}.`, option.reasons, inspection.conflicts);
    }
    // The images it will work from, verified complete against the manifest.
    const images = await this.journal._read('Reading the images', (db) => {
      const r = readOperation(db, operationId);
      const rows = verified<ImageRow>('operation_image', db.prepare('SELECT * FROM operation_image WHERE operation_id = ? ORDER BY step_no, store, workspace_id, item_key').all(operationId) as Row[]);
      const problems = [...imageValueProblems(rows), ...manifestProblems(r?.operation.intent ?? null, rows)];
      if (problems.length > 0) throw new RecoveryRefusedError(`${label} refused: the recorded images do not verify (${problems.join('; ')}).`, problems);
      return rows;
    });

    // Record the choice before any step runs.
    const actionId = await this.journal._write('Recording a recovery action', (db, at) => {
      const actions = verified<ActionRow>('recovery_action', db.prepare("SELECT * FROM recovery_action WHERE operation_id = ? AND status = 'running'").all(operationId) as Row[]);
      const status = readOperation(db, operationId)?.operation.status ?? 'unresolved';
      if (!RECOVERABLE.includes(status)) throw new RecoveryRefusedError(`Operation ${operationId} is ${status}; it is no longer recovered.`, ['not interrupted']);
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

    const order = kind === 'discard' ? [...inspection.steps].reverse() : inspection.steps;
    for (const step of order) {
      if (kind === 'complete') await options.hooks?.beforeStep?.(step.stepNo);
      await this.recoverStep(operationId, actionId, kind, step, images.filter((i) => i.step_no === step.stepNo));
    }

    this.fault('recovery-before-final', { operationId, actionId });
    // Every item of every store at its target image, before the locks go.
    const others = images.filter((i) => i.store !== 'state');
    const otherValues = new Map<ImageRow, ItemValue>();
    for (const store of ['runway', 'preferences'] as const) {
      const items = others.filter((i) => i.store === store);
      const values = this.readValues(null, store, items.map(ref));
      items.forEach((i, n) => otherValues.set(i, values[n]));
    }
    const status: OperationStatus = kind === 'complete' ? 'completed' : 'failed';
    await this.journal._write('Finishing a recovery action', (db, at) => {
      const a = requireRunning(db, actionId);
      const stateItems = images.filter((i) => i.store === 'state');
      const stateValues = this.readValues(db, 'state', stateItems.map(ref));
      const mismatched = [
        ...stateItems.filter((i, n) => stateValues[n] !== targetImage(kind, i)),
        ...others.filter((i) => otherValues.get(i) !== targetImage(kind, i)),
      ];
      if (mismatched.length > 0) {
        throw new RecoveryRefusedError(
          `${label} did not finish: ${mismatched.length} item(s) do not hold the ${kind === 'complete' ? 'after' : 'before'}-image. The workspaces stay locked.`,
          ['final verification failed'],
          mismatched.map((i) => conflictOf(i, 'does not hold its target image at the final verification')),
        );
      }
      insert(db, 'recovery_action', { ...a, status: 'completed', updated_at: at });
      if (kind === 'complete') options.hooks?.withinCompletion?.(db, at);
      transitionOperation(
        db,
        operationId,
        status,
        at,
        kind === 'complete'
          ? `completed by recovery action ${actionId}: every item verified at its after-image`
          : `discarded by recovery action ${actionId}: every affected item verified back at its before-image`,
      );
      db.prepare('DELETE FROM workspace_lock WHERE operation_id = ?').run(operationId);
    });
    return { actionId, status };
  }

  private async recoverStep(operationId: string, actionId: string, kind: RecoveryKind, step: StepEvidence, images: ImageRow[]): Promise<void> {
    const stepNo = step.stepNo;
    const label = kind === 'complete' ? 'Complete' : 'Discard';
    const refs = images.map(ref);
    // Each item: already at its target, to be moved from the other image, or a conflict.
    const plan = (values: ItemValue[]): ItemWrite[] => {
      const writes: ItemWrite[] = [];
      const conflicts: ItemConflict[] = [];
      images.forEach((i, n) => {
        if (values[n] === targetImage(kind, i)) return;
        if (values[n] === otherImage(kind, i)) writes.push({ workspaceId: i.workspace_id, key: i.item_key, value: targetImage(kind, i) });
        else conflicts.push(conflictOf(i, 'changed since the operation: it holds neither its before-image nor its after-image'));
      });
      if (conflicts.length > 0) {
        throw new RecoveryRefusedError(`${label} stopped before step ${stepNo}: ${conflicts.length} item(s) were changed by something else. Nothing in that step was changed.`, ['conflict'], conflicts);
      }
      return writes;
    };
    // A step recorded as applied counts only when its items hold the target image.
    const requireAtTarget = (values: ItemValue[], why: string) => {
      const off = images.filter((i, n) => values[n] !== targetImage(kind, i));
      if (off.length > 0) {
        throw new RecoveryRefusedError(`${label} stopped at step ${stepNo}: ${why}, but ${off.length} item(s) do not hold the target image.`, ['evidence inconsistent'], off.map((i) => conflictOf(i, why)));
      }
    };

    if (step.store === 'state') {
      // Authority, evidence, rows and the recovery step's record in one state transaction.
      this.fault('recovery-before-apply', { operationId, stepNo, actionId });
      await this.journal._write('Applying a recovery step', (db, at) => {
        requireRunning(db, actionId);
        const values = this.readValues(db, 'state', refs);
        if (recoveryStepApplied(db, actionId, stepNo)) {
          requireAtTarget(values, 'the step is recorded as applied');
          return;
        }
        this.participants.state!.write(db, plan(values));
        insert(db, 'recovery_step', { action_id: actionId, operation_id: operationId, step_no: stepNo, status: 'applied', updated_at: at });
      });
      this.fault('recovery-after-apply', { operationId, stepNo, actionId });
      return;
    }

    const recorded = await this.journal._read('Reading recovery progress', (db) => {
      requireRunning(db, actionId);
      return recoveryStepApplied(db, actionId, stepNo);
    });
    const marked = step.store === 'runway' && this.participants.runway!.hasMarker({ operationId, actionId, stepNo });
    if (recorded || marked) {
      requireAtTarget(this.readValues(null, step.store, refs), recorded ? 'the step is recorded as applied' : 'the step has its Runway marker');
      if (!recorded) await this.markRecoveryStep(actionId, stepNo);
      return;
    }
    this.fault('recovery-before-apply', { operationId, stepNo, actionId });
    const writes = plan(this.readValues(null, step.store, refs));
    if (step.store === 'runway') {
      this.participants.runway!.apply({ operationId, actionId, stepNo, at: this._clock() }, writes);
    } else if (writes.length > 0) {
      await this.participants.preferences!.apply(writes);
    }
    this.fault('recovery-after-apply', { operationId, stepNo, actionId });
    requireAtTarget(this.readValues(null, step.store, refs), 'the step was just applied');
    await this.markRecoveryStep(actionId, stepNo);
  }

  private async markRecoveryStep(actionId: string, stepNo: number): Promise<void> {
    await this.journal._write('Recording a recovery step', (db, at) => {
      requireRunning(db, actionId);
      const row = verified<RecoveryStepRow>('recovery_step', db.prepare('SELECT * FROM recovery_step WHERE action_id = ? AND step_no = ?').all(actionId, stepNo) as Row[])[0];
      if (!row) throw new Error(`Recovery action ${actionId} has no step ${stepNo}`);
      insert(db, 'recovery_step', { ...row, status: 'applied', updated_at: at });
    });
  }

  /**
   * Kevin's Leave unresolved: the operation is recorded unresolved, its
   * locks stay, and a finding names it (VERM-187 reads findings). Serialized
   * with Complete and Discard, so it never lands in the middle of one.
   */
  leaveUnresolved(operationId: string, detail: string): Promise<void> {
    return this.serial(async () => {
      const inspection = await this.inspect(operationId);
      await this.journal._write('Leaving an operation unresolved', (db, at) => {
        const status = readOperation(db, operationId)?.operation.status;
        if (!status || !RECOVERABLE.includes(status)) {
          throw new RecoveryRefusedError(`Operation ${operationId} is ${status ?? 'missing'}; only an interrupted operation is left unresolved.`, ['not interrupted']);
        }
        const reason = inspection.conflicts.length > 0 ? 'conflict' : 'unavailable';
        if (status !== 'unresolved') transitionOperation(db, operationId, 'unresolved', at, `left unresolved by Kevin: ${detail}`, reason);
        else appendEventRow(db, { operation_id: operationId, at, from_status: 'unresolved', to_status: 'unresolved', note: `left unresolved by Kevin: ${detail}` });
        db.prepare(
          `INSERT INTO finding (finding_id, check_id, severity, subject, detail, first_seen_at, last_run_id, resolved_at)
           VALUES (?, 'coordinated-operation', 'error', ?, ?, ?, NULL, NULL)
           ON CONFLICT (finding_id) DO UPDATE SET detail = excluded.detail, resolved_at = NULL`,
        ).run(`coordinated-operation:${operationId}`, operationId, `${inspection.kind} left unresolved; workspaces ${inspection.workspaces.join(', ')} stay locked. ${detail}`, at);
      });
    });
  }
}

const ref = (i: ImageRow): ItemRef => ({ workspaceId: i.workspace_id, key: i.item_key });
const targetImage = (kind: RecoveryKind, i: ImageRow): ItemValue => (kind === 'complete' ? i.after_value : i.before_value);
const otherImage = (kind: RecoveryKind, i: ImageRow): ItemValue => (kind === 'complete' ? i.before_value : i.after_value);
const conflictOf = (i: ImageRow, detail: string): ItemConflict => ({ stepNo: i.step_no, store: i.store, workspaceId: i.workspace_id, key: i.item_key, detail });

/** Recovery actions in progress, per state store: one runs at a time. */
const recoveryQueues = new WeakMap<StateStore, Promise<void>>();

/** The action, verified, if it is still the running one; otherwise a refusal. */
function requireRunning(db: DatabaseSync, actionId: string): ActionRow {
  const a = verified<ActionRow>('recovery_action', db.prepare('SELECT * FROM recovery_action WHERE action_id = ?').all(actionId) as Row[])[0];
  if (!a || a.status !== 'running') {
    throw new RecoveryRefusedError(`Recovery action ${actionId} is ${a?.status ?? 'missing'}; it no longer decides its operation and writes nothing more.`, ['superseded']);
  }
  return a;
}

function recoveryStepApplied(db: DatabaseSync, actionId: string, stepNo: number): boolean {
  const row = verified<RecoveryStepRow>('recovery_step', db.prepare('SELECT * FROM recovery_step WHERE action_id = ? AND step_no = ?').all(actionId, stepNo) as Row[])[0];
  return row?.status === 'applied';
}

// ─── Image manifest (completeness) ──────────────────────────────────────────

type ManifestItem = [stepNo: number, store: CoordinatedStore, workspaceId: string, key: string];

export interface ImageManifest {
  count: number;
  /** SHA-256 of the canonical item list. */
  sha256: string;
  items: ManifestItem[];
}

function manifestOf(items: ManifestItem[]): ImageManifest {
  const sorted = [...items].sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1));
  return { count: sorted.length, sha256: createHash('sha256').update(canonicalJson(sorted)).digest('hex'), items: sorted };
}

function imageValueProblems(images: readonly ImageRow[]): string[] {
  const problems: string[] = [];
  for (const i of images) {
    if (valueSha256(i.before_value) !== i.before_sha256) problems.push(`the before-image of ${i.item_key} (${i.workspace_id}) fails its SHA-256`);
    if (valueSha256(i.after_value) !== i.after_sha256) problems.push(`the after-image of ${i.item_key} (${i.workspace_id}) fails its SHA-256`);
  }
  return problems;
}

/**
 * Checks the image records against the manifest recorded in the operation's
 * intent (itself covered by the operation row's checksum): the manifest's own
 * SHA-256 and count, and exactly one image per listed item, none unlisted.
 */
function manifestProblems(intentText: string | null, images: readonly ImageRow[]): string[] {
  let manifest: ImageManifest | undefined;
  try {
    manifest = (JSON.parse(intentText ?? 'null') as { change?: { manifest?: ImageManifest } } | null)?.change?.manifest;
  } catch {
    manifest = undefined;
  }
  if (!manifest || !Array.isArray(manifest.items)) return ['the operation records no image manifest'];
  const problems: string[] = [];
  if (manifest.count !== manifest.items.length || manifestOf(manifest.items).sha256 !== manifest.sha256) problems.push('the image manifest fails its own checksum');
  const id = (m: ManifestItem) => canonicalJson(m);
  const expected = new Set(manifest.items.map(id));
  const found = images.map((i) => id([i.step_no, i.store, i.workspace_id, i.item_key]));
  const missing = [...expected].filter((e) => !found.includes(e));
  const unexpected = found.filter((f) => !expected.has(f));
  if (missing.length > 0) problems.push(`${missing.length} image record(s) listed in the manifest are missing`);
  if (unexpected.length > 0) problems.push(`${unexpected.length} image record(s) are not in the manifest`);
  if (images.length !== manifest.count) problems.push(`the manifest lists ${manifest.count} image(s); ${images.length} are recorded`);
  return problems;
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
  async run(hooks: CoordinatedHooks = {}): Promise<{ operationId: string; status: OperationStatus }> {
    for (let i = 0; i < this.steps.length; i++) {
      if (hooks.beforeStep) {
        try {
          await hooks.beforeStep(i + 1);
        } catch (err) {
          // Stopped before this step changed anything: what applied keeps its locks.
          let status: OperationStatus = 'applying';
          try {
            status = (await this.handle.finish()).status;
          } catch {
            // The journal failed: settled at the next start.
          }
          throw new CoordinatedStepError(`Stopped before step ${i + 1}: ${(err as Error)?.message ?? String(err)}. Nothing is retried.`, this.operationId, status);
        }
      }
      await this.runStep(i + 1);
    }
    const result = await this.handle.finish({ withinCompletion: hooks.withinCompletion });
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
      // An error does not prove the write was rolled back: the step's own
      // evidence decides. Rejected only when non-application is established.
      const message = (err as Error)?.message ?? String(err);
      const applied = await this.evidenceAfterError(stepNo, step);
      let status: OperationStatus = 'applying';
      try {
        if (applied === false) {
          await this.handle.recordOutcome(stepNo, 'rejected', { message, evidence: 'the step did not apply (its own evidence)' });
        } else {
          // A write seen after an error is not verified durable completion:
          // the step is recorded uncertain (whatever it was recorded as), so
          // finishing here, or settling after a restart, leaves the operation
          // applied-unverified with its locks. Nothing is replayed.
          await this.coord._journal()._write('Recording an uncertain step', (db, at) => {
            const row = readOperation(db, operationId)?.steps.find((s) => Number(s.step_no) === stepNo);
            if (!row) throw new Error(`Operation ${operationId} has no step ${stepNo}`);
            writeStepRow(db, {
              ...row,
              step_no: stepNo,
              status: 'uncertain',
              outcome: JSON.stringify({
                message,
                observedWrite: applied === true,
                evidence: applied === true ? 'the write is visible, but its store reported an error: durable completion is not established' : 'whether the step applied cannot be established',
              }),
              updated_at: at,
            });
          });
        }
        status = (await this.handle.finish()).status;
      } catch {
        // The journal itself failed: the step stays applying, settled at the next start.
      }
      const what = applied === false ? 'did not apply' : applied === true ? 'applied, but its store reported an error' : 'may or may not have applied';
      throw new CoordinatedStepError(`Step ${stepNo} (${step.store}: ${step.description}) ${what}: ${message}. Nothing is retried.`, operationId, status);
    }
    this.coord._fault('after-apply', { operationId, stepNo });
    if (step.store !== 'state') {
      await this.handle.recordOutcome(stepNo, 'succeeded', { evidence: step.store === 'runway' ? 'Runway step marker' : 'preference values' });
    }
  }

  /**
   * After a store reported an error: true when the step's write is visible,
   * false when its evidence shows it did not apply, null when that cannot be
   * established. Only false is a rejection; a visible write is still
   * recorded uncertain (see runStep).
   *   - state: rows and step status commit together, so the status decides;
   *   - Runway: rows and marker commit together, so the marker decides;
   *   - preferences: every value at its after-image (applied) or every value
   *     at its before-image (not applied); anything else is uncertain.
   */
  private async evidenceAfterError(stepNo: number, step: CoordinatedStepPlan): Promise<boolean | null> {
    const operationId = this.operationId;
    const p = this.coord._participants();
    try {
      if (step.store === 'state') {
        const status = await this.coord._journal()._read('Reading a step', (db) => readOperation(db, operationId)?.steps.find((s) => Number(s.step_no) === stepNo)?.status);
        return status === 'succeeded' ? true : status === 'applying' ? false : null;
      }
      if (step.store === 'runway') return p.runway!.hasMarker({ operationId, actionId: '', stepNo });
      const before = await this.coord._journal()._read('Reading the images', (db) =>
        db.prepare('SELECT workspace_id, item_key, before_value FROM operation_image WHERE operation_id = ? AND step_no = ?').all(operationId, stepNo) as { workspace_id: string; item_key: string; before_value: string | null }[],
      );
      const values = p.preferences!.read(step.writes);
      if (step.writes.every((w, n) => values[n] === w.value)) return true;
      const beforeOf = new Map(before.map((b) => [`${b.workspace_id}\u0000${b.item_key}`, b.before_value]));
      if (step.writes.every((w, n) => beforeOf.has(`${w.workspaceId}\u0000${w.key}`) && values[n] === beforeOf.get(`${w.workspaceId}\u0000${w.key}`))) return false;
      return null;
    } catch {
      return null;
    }
  }
}
