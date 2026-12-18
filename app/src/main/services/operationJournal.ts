// The operation journal (VERM-176, ADR-0014 §4–§6, proposal §3.8.1).
//
// The one local journal of consequential operations: membership changes,
// coordinated imports, consequential configuration writes, repairs and
// ADR-0015's coordinated local operations (VERM-137, VERM-146, VERM-152,
// VERM-244). No component builds its own.
//
// Protocol, for one operation:
//   1. begin(): the full intent (every planned step, redacted, never a
//      credential), the base state and the intended change are committed in
//      one transaction with the operation's workspace locks; then a boundary
//      backup is durably published. If that backup fails, the operation does
//      not start: it is recorded `failed` ("not started") and nothing has
//      touched the tracker.
//   2. Before each remote call, the step is committed `applying` (the
//      operation `applying`); its outcome is committed as soon as it is known:
//      `succeeded` or `rejected` from the tracker's own response, `uncertain`
//      when the response was lost.
//   3. Every 25 steps or 60 seconds, whichever comes first, another boundary
//      backup (failures are recorded and the operation continues: its intent
//      is already protected).
//   4. finish(): the final status is decided from the recorded outcomes only
//      and committed with the lock release, then a final boundary backup. If
//      that backup fails, the outcome stays committed; the failure is reported
//      and the next backup carries it.
//
// After a crash, settleInterrupted() decides from the records alone what can
// be decided (an operation interrupted before any remote write did not run; a
// step left `applying` is uncertain). After a crash or a restore, an operation
// whose outcome is not recorded is `applied-unverified`, and reconcile() asks
// its owner to observe the tracker. Observation describes the state seen,
// never execution history: it yields `state-verified` or `unresolved`, never
// `completed` and never `failed`.
//
// Nothing here replays an operation. There is no way to resume one: a handle
// exists only for an operation begun in this process. A repeat is a new
// operation Kevin starts, linked to the original by `repeatOf`; for a
// non-idempotent kind whose original outcome is uncertain it needs his
// acknowledgement that it may duplicate the effect.
//
// No claim of atomicity or of distributed locking: the locks are local to
// this installation, and remote writes are not transactional.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  UNFINISHED_STATUSES,
  deleteLockRow,
  readOperation,
  transitionOperation,
  writeLockRow,
  writeOperationRow,
  writeStepRow,
  type EventRow,
  type OperationRow,
  type OperationStatus,
  type StepRow,
  type StepStatus,
  type UnresolvedReason,
  appendEventRow,
} from './stateDb';
import { inImmediateTransaction } from './sqliteStore';
import { operationKind, type OperationKindSpec } from './operationKinds';
import type { StateStore } from './stateStore';

/** The approved initial boundary interval (ADR-0014 §6), kept after measurement (RUNBOOK). */
export const BOUNDARY_INTERVAL_STEPS = 25;
export const BOUNDARY_INTERVAL_MS = 60_000;

/** The intent format written into `operation.intent`. */
export const INTENT_VERSION = 1;

export type JournalRefusal =
  | 'unknown-kind'
  | 'invalid'
  | 'credential'
  | 'lock-held'
  | 'backup-failed'
  | 'repeat-refused'
  | 'repeat-unconfirmed'
  | 'not-reconcilable';

/** The journal refused a request. Nothing was sent to the tracker. */
export class JournalRefusedError extends Error {
  constructor(
    readonly code: JournalRefusal,
    message: string,
    readonly operationId?: string,
  ) {
    super(message);
    this.name = 'JournalRefusedError';
  }
}

// ─── Redaction ──────────────────────────────────────────────────────────────

// Keys that name a credential. A key ending in "Ref" names a credential
// reference (where a secret is kept), which is allowed.
const CREDENTIAL_KEY = /(token|secret|password|passwd|passphrase|authorization|api[-_]?key|cookie|private[-_]?key|credential)(?!.*ref$)/i;
// Values that are credentials whatever their key: YouTrack permanent tokens,
// HTTP authorization values, JWTs and PEM private keys.
const CREDENTIAL_VALUE = [/^perm[:-][A-Za-z0-9+/=._-]{8,}/, /^(Bearer|Basic)\s+\S{8,}/i, /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

/**
 * Throws when `value` holds something that looks like a credential. Intent,
 * base state and recorded tracker responses are checked before they are
 * written, so a credential can never reach the journal or its backups.
 */
export function assertNoCredential(value: unknown, path = 'intent'): void {
  if (typeof value === 'string') {
    if (CREDENTIAL_VALUE.some((re) => re.test(value))) {
      throw new JournalRefusedError('credential', `${path} holds a credential; the journal never records one. Nothing was written.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoCredential(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEY.test(k) && typeof v === 'string' && v !== '') {
        throw new JournalRefusedError('credential', `${path}.${k} looks like a credential; the journal never records one. Nothing was written.`);
      }
      assertNoCredential(v, `${path}.${k}`);
    }
  }
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

// ─── Records as callers see them ────────────────────────────────────────────

export interface OperationIntent {
  version: number;
  kind: string;
  idempotent: boolean;
  recognition: OperationKindSpec['recognition'];
  workspaces: string[];
  change: unknown;
  steps: string[];
  repeatOf?: { operationId: string; duplicateRiskAcknowledged: boolean };
}

export interface JournalOperation {
  operationId: string;
  installationId: string;
  kind: string;
  owner: string;
  workspaceId: string | null;
  trackerContext: string | null;
  /** Null once compacted. */
  intent: OperationIntent | null;
  baseState: unknown;
  status: OperationStatus;
  unresolvedReason: UnresolvedReason | null;
  createdAt: string;
  updatedAt: string;
  steps: { stepNo: number; description: string; status: StepStatus; outcome: unknown; updatedAt: string }[];
  events: { at: string; from: string | null; to: string; note: string | null }[];
  /**
   * True only when the records establish that this operation sent nothing to
   * the tracker (see nothingSent()). Recovery decisions use this, never the
   * event note.
   */
  nothingSent: boolean;
}

/**
 * Whether the journal's records establish that an operation sent nothing to
 * the tracker: it is `failed` and none of its steps was ever committed
 * `applying`. Reliable because every step is committed `applying` before its
 * remote call, and because only the "not started" paths (a failed
 * pre-operation backup, abandon(), or start-up settling a `pending`
 * operation) leave a `failed` operation with every step `planned`: a
 * rejection is recorded on its step, and a restored `pending` or `applying`
 * operation becomes `applied-unverified`, never `failed`. Any other status,
 * a compacted operation or one without steps is never "nothing sent".
 */
export function nothingSent(status: OperationStatus, stepStatuses: readonly StepStatus[]): boolean {
  return status === 'failed' && stepStatuses.length > 0 && stepStatuses.every((s) => s === 'planned');
}

function parse(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function toJournalOperation(r: { operation: OperationRow; steps: StepRow[]; events: EventRow[] }): JournalOperation {
  const o = r.operation;
  return {
    operationId: o.operation_id,
    installationId: o.installation_id,
    kind: o.kind,
    owner: o.owner,
    workspaceId: o.workspace_id,
    trackerContext: o.tracker_context,
    intent: parse(o.intent) as OperationIntent | null,
    baseState: parse(o.base_state),
    status: o.status,
    unresolvedReason: o.unresolved_reason,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    steps: r.steps.map((s) => ({
      stepNo: Number(s.step_no),
      description: s.description,
      status: s.status,
      outcome: parse(s.outcome),
      updatedAt: s.updated_at,
    })),
    events: r.events.map((e) => ({ at: e.at, from: e.from_status, to: e.to_status, note: e.note })),
    nothingSent: nothingSent(o.status, r.steps.map((s) => s.status)),
  };
}

// ─── Progress and fault injection ───────────────────────────────────────────

export type BoundaryReason = 'pre-operation' | 'interval' | 'final';

export type JournalProgress =
  | { phase: 'backup-started'; reason: BoundaryReason; operationId: string }
  | { phase: 'backup-finished'; reason: BoundaryReason; operationId: string; ms: number }
  | { phase: 'backup-failed'; reason: BoundaryReason; operationId: string; ms: number; error: string };

/**
 * Points where a test stops the protocol, as a killed process would. Each
 * hook runs synchronously between two durable commits; a throw ends the work
 * there (tests only).
 */
export const JOURNAL_FAULT_POINTS = [
  'after-intent',
  'after-pre-backup',
  'before-remote',
  'after-remote',
  'after-outcome',
  'before-final',
  'after-final-commit',
] as const;
export type JournalFaultPoint = (typeof JOURNAL_FAULT_POINTS)[number];
export type JournalFaults = Partial<Record<JournalFaultPoint, (ctx: { operationId: string; stepNo?: number }) => void>>;

// ─── The journal ────────────────────────────────────────────────────────────

export interface BeginInput {
  kind: string;
  /** Every workspace the operation affects; each is locked until it is final. */
  workspaceIds?: string[];
  trackerContext: string | null;
  /** The state the operation was planned from. */
  baseState: unknown;
  /** The intended change. */
  change: unknown;
  /** Every planned step, in order. */
  steps: string[];
  /** A repeat of an earlier operation, which Kevin started after reviewing it. */
  repeatOf?: { operationId: string; acknowledgeDuplicateRisk?: boolean };
  onProgress?: (progress: JournalProgress) => void;
  /**
   * Further intent rows (VERM-244: before- and after-images), written in the
   * same transaction as the operation, its steps and its locks. A throw
   * writes nothing.
   */
  withinIntent?: (db: DatabaseSync, operationId: string, at: string) => void;
  /**
   * Further protection taken after the intent and before the pre-operation
   * boundary backup (VERM-244: the verified Runway backup), so that backup
   * records it. A rejection means the operation does not start.
   */
  protect?: (operationId: string) => Promise<void>;
  /**
   * The operation's ID, when its owner must name it in what its steps write
   * (VERM-252: the migration's commit point records it). A fresh UUID;
   * an ID already in the journal is refused.
   */
  operationId?: string;
}

export interface BackupRecord {
  reason: BoundaryReason;
  ok: boolean;
  ms: number;
  name?: string;
  error?: string;
}

export interface FinishResult {
  operationId: string;
  status: OperationStatus;
  backups: BackupRecord[];
  /** Set when the final boundary backup failed: the outcome is committed in the live database only. */
  finalBackupError?: string;
}

export type Observation =
  | { state: 'intended'; detail?: string }
  | { state: 'original'; detail?: string }
  | { state: 'neither'; detail?: string }
  | { state: 'unavailable'; detail?: string }
  | { state: 'unobservable'; detail?: string };

export interface ReconcileResult {
  operationId: string;
  status: 'state-verified' | 'unresolved';
  reason: UnresolvedReason | null;
  detail: string;
}

export interface SettleReport {
  /** Every operation found interrupted (pending, applying, applied-unverified), as found. */
  interrupted: JournalOperation[];
  /** What the records alone decided. */
  settled: { operationId: string; from: OperationStatus; to: OperationStatus; note: string }[];
  /** Operations that now need their owner's reconciliation or Kevin's decision. */
  needsReconciliation: string[];
}

export interface OperationJournalOptions {
  faults?: JournalFaults;
}

const RECONCILABLE: readonly OperationStatus[] = ['applied-unverified', 'unresolved'];
/** Statuses in which a repeat's original outcome is uncertain. */
const UNCERTAIN: readonly OperationStatus[] = ['applied-unverified', 'unresolved', 'state-verified', 'quarantined'];

export class OperationJournal {
  constructor(
    private readonly store: StateStore,
    private readonly opts: OperationJournalOptions = {},
  ) {}

  private fault(point: JournalFaultPoint, operationId: string, stepNo?: number): void {
    this.opts.faults?.[point]?.({ operationId, stepNo });
  }

  private at(): string {
    return this.store.clock().toISOString();
  }

  /** Runs `work` in the store's write queue, inside one transaction on the journal. */
  private write<T>(purpose: string, work: (db: DatabaseSync, at: string) => T): Promise<T> {
    return this.store.run(() => {
      const db = this.store.requireJournal(purpose);
      return inImmediateTransaction(db, () => work(db, this.at()));
    });
  }

  /** Reads in the queue, so a read never sees half of a write. */
  private read<T>(purpose: string, work: (db: DatabaseSync) => T): Promise<T> {
    return this.store.run(() => work(this.store.requireJournal(purpose)));
  }

  /** The warning a repeat of `operationId` must carry, or null when a repeat cannot duplicate anything. */
  async repeatWarning(operationId: string): Promise<string | null> {
    const op = await this.get(operationId);
    if (!op) throw new JournalRefusedError('repeat-refused', `There is no operation ${operationId} to repeat.`);
    return repeatWarningFor(op);
  }

  /**
   * Records a new operation and protects its intent with a verified boundary
   * backup. Resolves with the handle the caller runs its steps through; rejects
   * with JournalRefusedError (nothing sent to the tracker) when it cannot start.
   */
  async begin(input: BeginInput): Promise<OperationHandle> {
    const spec = operationKind(input.kind);
    if (!spec) throw new JournalRefusedError('unknown-kind', `Operation kind ${input.kind} is not registered. Nothing was written.`);
    if (!Array.isArray(input.steps) || input.steps.length === 0 || input.steps.some((s) => typeof s !== 'string' || !s.trim())) {
      throw new JournalRefusedError('invalid', 'An operation needs at least one described step. Nothing was written.');
    }
    const workspaces = [...new Set(input.workspaceIds ?? [])];
    if (workspaces.some((w) => typeof w !== 'string' || !w)) throw new JournalRefusedError('invalid', 'A workspace ID is empty. Nothing was written.');
    assertNoCredential(input.change, 'intent.change');
    assertNoCredential(input.baseState, 'baseState');
    assertNoCredential(input.steps, 'intent.steps');
    assertNoCredential(input.trackerContext, 'trackerContext');

    const installationId = this.store.installationId;
    if (input.operationId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.operationId)) {
      throw new JournalRefusedError('invalid', 'A preset operation ID must be a UUID. Nothing was written.');
    }
    const operationId = input.operationId ?? randomUUID();
    const purpose = `The ${input.kind} operation`;

    await this.write(purpose, (db, at) => {
      if (!installationId) throw new JournalRefusedError('invalid', 'This installation has no readable installation ID. Nothing was written.');
      if (readOperation(db, operationId)) throw new JournalRefusedError('invalid', `Operation ${operationId} already exists. Nothing was written.`);
      let repeatOf: OperationIntent['repeatOf'];
      let takeOver: string | null = null;
      if (input.repeatOf) {
        const original = readOperation(db, input.repeatOf.operationId);
        if (!original) throw new JournalRefusedError('repeat-refused', `There is no operation ${input.repeatOf.operationId} to repeat. Nothing was written.`);
        if (original.operation.kind !== input.kind) {
          throw new JournalRefusedError('repeat-refused', `A repeat must be of the same kind as ${input.repeatOf.operationId}. Nothing was written.`);
        }
        const o = toJournalOperation(original);
        if (o.status === 'pending' || o.status === 'applying') {
          throw new JournalRefusedError('repeat-refused', `Operation ${o.operationId} is still in progress; it cannot be repeated. Nothing was written.`);
        }
        const warning = repeatWarningFor(o);
        if (warning && !input.repeatOf.acknowledgeDuplicateRisk) {
          throw new JournalRefusedError('repeat-unconfirmed', `${warning} Nothing was written.`, o.operationId);
        }
        repeatOf = { operationId: o.operationId, duplicateRiskAcknowledged: Boolean(warning && input.repeatOf.acknowledgeDuplicateRisk) };
        takeOver = o.operationId;
      }
      const intent: OperationIntent = {
        version: INTENT_VERSION,
        kind: input.kind,
        idempotent: spec.idempotent,
        recognition: spec.recognition,
        workspaces,
        change: input.change ?? null,
        steps: input.steps,
      };
      if (repeatOf) intent.repeatOf = repeatOf;
      writeOperationRow(db, {
        operation_id: operationId,
        installation_id: installationId,
        kind: input.kind,
        owner: spec.owner,
        workspace_id: workspaces[0] ?? null,
        tracker_context: input.trackerContext,
        intent: JSON.stringify(intent),
        base_state: json(input.baseState ?? null),
        status: 'pending',
        unresolved_reason: null,
        created_at: at,
        updated_at: at,
        compacted_at: null,
      });
      input.steps.forEach((description, i) =>
        writeStepRow(db, { operation_id: operationId, step_no: i + 1, description, status: 'planned', outcome: null, updated_at: at }),
      );
      appendEventRow(db, {
        operation_id: operationId,
        at,
        from_status: null,
        to_status: 'pending',
        note: repeatOf ? `intent recorded; repeat of ${repeatOf.operationId}` : 'intent recorded',
      });
      for (const workspaceId of workspaces) {
        const held = db.prepare('SELECT operation_id FROM workspace_lock WHERE workspace_id = ?').get(workspaceId) as
          | { operation_id: string }
          | undefined;
        if (held && held.operation_id !== takeOver) {
          throw new JournalRefusedError('lock-held', `Workspace ${workspaceId} is locked by unfinished operation ${held.operation_id}. Nothing was written.`, held.operation_id);
        }
        if (held) {
          // The workspace stays locked: the lock passes to the repeat, recorded on the original.
          const status = readOperation(db, held.operation_id)?.operation.status ?? 'unresolved';
          deleteLockRow(db, workspaceId);
          appendEventRow(db, { operation_id: held.operation_id, at, from_status: status, to_status: status, note: `workspace ${workspaceId} lock passed to repeat ${operationId}` });
        }
        writeLockRow(db, { workspace_id: workspaceId, operation_id: operationId, acquired_at: at });
      }
      input.withinIntent?.(db, operationId, at);
    });
    this.fault('after-intent', operationId);

    const handle = new OperationHandle(this, operationId, input.steps.length, input.onProgress, Boolean(spec.coordinated));
    let protectError: string | null = null;
    if (input.protect) {
      try {
        await input.protect(operationId);
      } catch (err) {
        protectError = (err as Error)?.message ?? String(err);
      }
    }
    const backup: BackupRecord = protectError === null ? await handle.boundary('pre-operation') : { reason: 'pre-operation', ok: false, ms: 0, error: protectError };
    if (!backup.ok) {
      // Fail closed: nothing has touched the tracker. Recorded, and the locks released.
      let recorded = '';
      try {
        await this.write(purpose, (db, at) => {
          transitionOperation(db, operationId, 'failed', at, `not started: the pre-operation boundary backup failed (${backup.error}); nothing was sent`);
          releaseLocks(db, operationId);
        });
      } catch (err) {
        // The journal itself is now unusable; at the next start the operation is settled as not started.
        recorded = ` It could not be recorded as not started either (${(err as Error).message}); that is settled at the next start.`;
      }
      throw new JournalRefusedError('backup-failed', `${purpose} did not start: its boundary backup could not be written and verified (${backup.error}). Nothing was sent to the tracker.${recorded}`, operationId);
    }
    this.fault('after-pre-backup', operationId);
    return handle;
  }

  /** One operation with its steps and events, each row verified. */
  get(operationId: string): Promise<JournalOperation | null> {
    return this.read('Reading the journal', (db) => {
      const r = readOperation(db, operationId);
      return r ? toJournalOperation(r) : null;
    });
  }

  /** Operations in the given statuses (every operation when omitted), oldest first, each verified. */
  list(statuses?: readonly OperationStatus[]): Promise<JournalOperation[]> {
    return this.read('Reading the journal', (db) => {
      const ids = db.prepare('SELECT operation_id, status FROM operation ORDER BY created_at, operation_id').all() as {
        operation_id: string;
        status: OperationStatus;
      }[];
      return ids
        .filter((r) => !statuses || statuses.includes(r.status))
        .map((r) => readOperation(db, r.operation_id))
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .map(toJournalOperation);
    });
  }

  /**
   * At startup: lists interrupted operations and decides, from this
   * installation's own records alone, what they establish. Never calls the
   * tracker and never replays anything:
   *   - `pending` with no step started: interrupted before any remote write,
   *     so it did not run (`failed`, "not started"), locks released;
   *   - `applying`: a step left `applying` becomes `uncertain`; then the
   *     recorded outcomes decide, as finish() would: every step succeeded →
   *     `completed`; a rejection and nothing uncertain → `failed`; otherwise
   *     `applied-unverified`, for reconciliation;
   *   - `applied-unverified` is left for reconciliation.
   * Another installation's operations were quarantined when the database was
   * opened and are never touched here.
   */
  async settleInterrupted(): Promise<SettleReport> {
    return this.write('Settling interrupted operations', (db, at) => {
      const installationId = this.store.installationId;
      const report: SettleReport = { interrupted: [], settled: [], needsReconciliation: [] };
      const rows = db
        .prepare(`SELECT operation_id FROM operation WHERE status IN ('pending', 'applying', 'applied-unverified') ORDER BY created_at, operation_id`)
        .all() as { operation_id: string }[];
      for (const { operation_id } of rows) {
        const r = readOperation(db, operation_id);
        if (!r) continue;
        const op = toJournalOperation(r);
        report.interrupted.push(op);
        if (op.installationId !== installationId) continue;
        const settle = (to: OperationStatus, note: string) => {
          transitionOperation(db, operation_id, to, at, note);
          if (to === 'completed' || to === 'failed') releaseLocks(db, operation_id);
          report.settled.push({ operationId: operation_id, from: op.status, to, note });
        };
        if (op.status === 'pending' && op.steps.every((s) => s.status === 'planned')) {
          settle('failed', 'not started: interrupted before any remote write; nothing was sent');
          continue;
        }
        if (op.status === 'pending' || op.status === 'applying') {
          for (const s of r.steps.filter((s) => s.status === 'applying')) {
            writeStepRow(db, { ...s, step_no: Number(s.step_no), status: 'uncertain', outcome: JSON.stringify({ detail: 'interrupted after the request may have been sent; its response was not recorded' }), updated_at: at });
          }
          const statuses = readOperation(db, operation_id)?.steps.map((s) => s.status) ?? [];
          const coordinated = Boolean(operationKind(op.kind)?.coordinated);
          const decided = coordinated ? decideCoordinated(statuses) : decideFromRecords(statuses);
          if (decided === 'completed' && operationKind(op.kind)?.ownerFinish) {
            settle('applied-unverified', 'interrupted after every step applied, before its owner finished it: the owner verifies and finishes it, or Kevin decides');
          } else if (decided === 'completed') settle('completed', 'every step was recorded as succeeded before the interruption');
          else if (decided === 'failed') settle('failed', coordinated ? 'no local step applied (recorded) before the interruption' : 'the tracker rejected a step (recorded) and no step is uncertain');
          else if (coordinated) settle('applied-unverified', 'interrupted: some local steps may have applied; Complete, Discard or Leave unresolved is Kevin\'s decision');
          else settle('applied-unverified', 'interrupted: the outcome is not fully recorded; reconcile against the tracker');
        }
        if (readOperation(db, operation_id)?.operation.status === 'applied-unverified') report.needsReconciliation.push(operation_id);
      }
      return report;
    });
  }

  /**
   * Classifies an operation whose outcome is not recorded, from its owner's
   * observation of the tracker. Observation is not execution history: the
   * result is `state-verified` (the desired state is present; not proof that
   * this operation made it) or `unresolved` with its reason, never
   * `completed` and never `failed`. Nothing is written to the tracker and
   * nothing is replayed. `observe` runs outside the write queue.
   */
  async reconcile(operationId: string, observe: (op: JournalOperation) => Promise<Observation>): Promise<ReconcileResult> {
    const op = await this.get(operationId);
    if (!op) throw new JournalRefusedError('not-reconcilable', `There is no operation ${operationId}.`);
    if (op.installationId !== this.store.installationId || op.status === 'quarantined') {
      throw new JournalRefusedError('not-reconcilable', `Operation ${operationId} came from another installation and is quarantined: it is shown, never reconciled or replayed.`, operationId);
    }
    if (!RECONCILABLE.includes(op.status)) {
      throw new JournalRefusedError('not-reconcilable', `Operation ${operationId} is ${op.status}; only an operation whose outcome is uncertain is reconciled.`, operationId);
    }
    if (operationKind(op.kind)?.coordinated) {
      throw new JournalRefusedError('not-reconcilable', `Operation ${operationId} is a coordinated local operation: it is recovered by Kevin's Complete, Discard or Leave unresolved, from its own evidence.`, operationId);
    }
    const spec = operationKind(op.kind);
    let observation: Observation;
    if (!spec || spec.recognition === 'unobservable' || op.intent === null) {
      observation = { state: 'unobservable', detail: !spec ? `kind ${op.kind} is not registered` : op.intent === null ? 'the intent was compacted' : `the effect of ${op.kind} cannot be recognized` };
    } else {
      try {
        observation = await observe(op);
      } catch (err) {
        observation = { state: 'unavailable', detail: (err as Error)?.message ?? String(err) };
      }
    }
    const [status, reason] = classify(observation);
    const detail = observation.detail ?? describe(observation);
    await this.write('Reconciling an operation', (db, at) => {
      const now = readOperation(db, operationId);
      if (!now || now.operation.status !== op.status) {
        throw new JournalRefusedError('not-reconcilable', `Operation ${operationId} changed while it was being reconciled; nothing was recorded.`, operationId);
      }
      transitionOperation(db, operationId, status, at, `reconciled: ${detail}`, reason);
      if (status === 'state-verified') releaseLocks(db, operationId);
    });
    return { operationId, status, reason, detail };
  }

  // ─── Used by OperationHandle ──────────────────────────────────────────────

  /** @internal */
  _store(): StateStore {
    return this.store;
  }
  /** @internal */
  _fault(point: JournalFaultPoint, operationId: string, stepNo?: number): void {
    this.fault(point, operationId, stepNo);
  }
  /** @internal */
  _write<T>(purpose: string, work: (db: DatabaseSync, at: string) => T): Promise<T> {
    return this.write(purpose, work);
  }
  /** @internal */
  _read<T>(purpose: string, work: (db: DatabaseSync) => T): Promise<T> {
    return this.read(purpose, work);
  }
  /** @internal */
  _now(): number {
    return this.store.clock().getTime();
  }
}

function releaseLocks(db: DatabaseSync, operationId: string): void {
  db.prepare('DELETE FROM workspace_lock WHERE operation_id = ?').run(operationId);
}

/** The final status the recorded step outcomes establish, or null when they do not establish one. */
/**
 * A coordinated local operation is decided by its records only when they
 * leave no doubt: every step succeeded, or none applied (each still planned
 * or rejected, which for a local step means rolled back). Anything else
 * waits for Kevin's recovery decision.
 */
function decideCoordinated(statuses: readonly StepStatus[]): 'completed' | 'failed' | null {
  if (statuses.length > 0 && statuses.every((s) => s === 'succeeded')) return 'completed';
  if (statuses.every((s) => s === 'planned' || s === 'rejected')) return 'failed';
  return null;
}

function decideFromRecords(statuses: readonly StepStatus[]): 'completed' | 'failed' | null {
  if (statuses.some((s) => s === 'uncertain' || s === 'applying')) return null;
  if (statuses.some((s) => s === 'rejected')) return 'failed';
  if (statuses.length > 0 && statuses.every((s) => s === 'succeeded')) return 'completed';
  return null;
}

function classify(o: Observation): ['state-verified', null] | ['unresolved', UnresolvedReason] {
  switch (o.state) {
    case 'intended':
      return ['state-verified', null];
    case 'original':
      return ['unresolved', 'original-state'];
    case 'neither':
      return ['unresolved', 'conflict'];
    case 'unavailable':
      return ['unresolved', 'unavailable'];
    case 'unobservable':
      return ['unresolved', 'unobservable'];
  }
}

function describe(o: Observation): string {
  switch (o.state) {
    case 'intended':
      return 'the intended state is present; this does not prove that this operation made it';
    case 'original':
      return 'the original state is present; whether the operation ran is uncertain, and it is never repeated automatically';
    case 'neither':
      return 'the tracker matches neither the original nor the intended state';
    case 'unavailable':
      return 'the tracker state could not be read';
    case 'unobservable':
      return 'the effect cannot be reliably recognized';
  }
}

function repeatWarningFor(op: JournalOperation): string | null {
  const spec = operationKind(op.kind);
  const idempotent = spec?.idempotent ?? op.intent?.idempotent ?? false;
  if (idempotent) return null;
  if (!UNCERTAIN.includes(op.status)) return null;
  return `Operation ${op.operationId} (${op.kind}) may already have taken effect (${op.status}${op.unresolvedReason ? `: ${op.unresolvedReason}` : ''}). ${op.kind} is not idempotent, so repeating it may duplicate its effect.`;
}

// ─── One operation in progress ──────────────────────────────────────────────

/** How a failed remote call is recorded when the caller does not classify it. */
export function defaultFailureOutcome(err: unknown): 'rejected' | 'uncertain' {
  const status = (err as { status?: unknown } | null)?.status;
  // A 4xx answer is the tracker's own refusal; anything else (5xx, a lost
  // connection, a timeout) leaves the outcome uncertain.
  return typeof status === 'number' && status >= 400 && status < 500 ? 'rejected' : 'uncertain';
}

function responseSummary(value: unknown): unknown {
  if (value === undefined) return null;
  return value;
}

export class OperationHandle {
  private stepsSinceBoundary = 0;
  private lastBoundaryAt: number;
  private finished = false;
  readonly backups: BackupRecord[] = [];

  constructor(
    private readonly journal: OperationJournal,
    readonly operationId: string,
    readonly stepCount: number,
    private readonly onProgress?: (p: JournalProgress) => void,
    /** A coordinated local operation (VERM-244): a partial outcome waits for recovery. */
    private readonly coordinated = false,
  ) {
    this.lastBoundaryAt = journal._now();
  }

  /** @internal Writes a boundary backup; never throws. */
  async boundary(reason: BoundaryReason): Promise<BackupRecord> {
    const started = Date.now();
    this.onProgress?.({ phase: 'backup-started', reason, operationId: this.operationId });
    let record: BackupRecord;
    try {
      const published = await this.journal._store().backupNow('boundary', this.operationId);
      record = { reason, ok: true, ms: Date.now() - started, name: published.name };
      this.onProgress?.({ phase: 'backup-finished', reason, operationId: this.operationId, ms: record.ms });
    } catch (err) {
      record = { reason, ok: false, ms: Date.now() - started, error: (err as Error)?.message ?? String(err) };
      this.onProgress?.({ phase: 'backup-failed', reason, operationId: this.operationId, ms: record.ms, error: record.error as string });
    }
    this.backups.push(record);
    this.stepsSinceBoundary = 0;
    this.lastBoundaryAt = this.journal._now();
    return record;
  }

  private checkStep(stepNo: number): void {
    if (this.finished) throw new Error(`Operation ${this.operationId} is already finished`);
    if (!Number.isInteger(stepNo) || stepNo < 1 || stepNo > this.stepCount) throw new Error(`Operation ${this.operationId} has no step ${stepNo}`);
  }

  /** Commits that step `stepNo` is about to be sent. Call immediately before the remote call. */
  async startStep(stepNo: number): Promise<void> {
    this.checkStep(stepNo);
    await this.journal._write('Recording a step', (db, at) => {
      const r = readOperation(db, this.operationId);
      if (!r) throw new Error(`No operation ${this.operationId}`);
      const step = r.steps.find((s) => Number(s.step_no) === stepNo);
      if (!step || step.status !== 'planned') throw new Error(`Step ${stepNo} of ${this.operationId} was already started`);
      if (r.operation.status === 'pending') transitionOperation(db, this.operationId, 'applying', at, 'first remote write');
      writeStepRow(db, { ...step, step_no: stepNo, status: 'applying', updated_at: at });
    });
  }

  /** Commits a step's outcome, from the tracker's own response (or its loss). */
  async recordOutcome(stepNo: number, outcome: 'succeeded' | 'rejected' | 'uncertain', response?: unknown): Promise<void> {
    this.checkStep(stepNo);
    assertNoCredential(response, `step ${stepNo} outcome`);
    await this.journal._write('Recording a step outcome', (db, at) => {
      const r = readOperation(db, this.operationId);
      const step = r?.steps.find((s) => Number(s.step_no) === stepNo);
      if (!step || step.status !== 'applying') throw new Error(`Step ${stepNo} of ${this.operationId} is not in progress`);
      writeStepRow(db, { ...step, step_no: stepNo, status: outcome, outcome: json(responseSummary(response)), updated_at: at });
    });
    this.journal._fault('after-outcome', this.operationId, stepNo);
    this.stepsSinceBoundary += 1;
    if (this.stepsSinceBoundary >= BOUNDARY_INTERVAL_STEPS || this.journal._now() - this.lastBoundaryAt >= BOUNDARY_INTERVAL_MS) {
      await this.boundary('interval');
    }
  }

  /**
   * Runs one remote step under the protocol: commits it `applying`, makes the
   * call, then commits its outcome. A thrown call is recorded `rejected` or
   * `uncertain` (by `classifyFailure`, defaulting to the HTTP status) and
   * rethrown. `summarize` turns the response into what is recorded (no
   * credential).
   */
  async runStep<T>(
    stepNo: number,
    call: () => Promise<T>,
    options: { summarize?: (value: T) => unknown; classifyFailure?: (err: unknown) => 'rejected' | 'uncertain' } = {},
  ): Promise<T> {
    await this.startStep(stepNo);
    this.journal._fault('before-remote', this.operationId, stepNo);
    let value: T;
    try {
      value = await call();
    } catch (err) {
      const outcome = (options.classifyFailure ?? defaultFailureOutcome)(err);
      const e = err as { status?: unknown; message?: unknown } | null;
      await this.recordOutcome(stepNo, outcome, { status: typeof e?.status === 'number' ? e.status : null, message: typeof e?.message === 'string' ? e.message.slice(0, 500) : String(err).slice(0, 500) });
      throw err;
    }
    this.journal._fault('after-remote', this.operationId, stepNo);
    await this.recordOutcome(stepNo, 'succeeded', options.summarize ? options.summarize(value) : null);
    return value;
  }

  /**
   * Abandons an operation none of whose steps was started: recorded `failed`
   * ("not started"), locks released. Refused once any step was sent.
   */
  async abandon(note: string): Promise<void> {
    if (this.finished) throw new Error(`Operation ${this.operationId} is already finished`);
    await this.journal._write('Abandoning an operation', (db, at) => {
      const r = readOperation(db, this.operationId);
      if (!r) throw new Error(`No operation ${this.operationId}`);
      if (r.steps.some((s) => s.status !== 'planned')) throw new Error(`Operation ${this.operationId} has sent a step; it cannot be abandoned, only finished`);
      transitionOperation(db, this.operationId, 'failed', at, `not started: ${note}; nothing was sent`);
      releaseLocks(db, this.operationId);
    });
    this.finished = true;
  }

  /**
   * Commits the final status decided from the recorded outcomes, releasing
   * the locks when it is final, then writes the final boundary backup.
   *   - every step succeeded → `completed`;
   *   - a step rejected and none uncertain → `failed` (the steps record which
   *     succeeded; compensation is the owner's);
   *   - a step uncertain → `applied-unverified`, locks kept, for
   *     reconciliation.
   * A step not attempted after a rejection is fine; one not attempted
   * otherwise is a caller error (nothing is committed).
   */
  async finish(options: { withinCompletion?: (db: DatabaseSync, at: string) => void } = {}): Promise<FinishResult> {
    if (this.finished) throw new Error(`Operation ${this.operationId} is already finished`);
    this.journal._fault('before-final', this.operationId);
    const status = await this.journal._write('Finishing an operation', (db, at) => {
      const r = readOperation(db, this.operationId);
      if (!r) throw new Error(`No operation ${this.operationId}`);
      const statuses = r.steps.map((s) => s.status);
      if (statuses.includes('applying')) throw new Error(`Operation ${this.operationId} has a step in progress`);
      let to: OperationStatus;
      if (this.coordinated) {
        const decided = decideCoordinated(statuses);
        to = decided ?? 'applied-unverified';
        const note =
          to === 'completed'
            ? 'every local step applied with its evidence'
            : to === 'failed'
              ? 'no local step applied'
              : 'a local step did not apply after others did; Complete, Discard or Leave unresolved is Kevin\'s decision';
        // The owner's last writes (VERM-252), in the transaction that completes it.
        if (to === 'completed') options.withinCompletion?.(db, at);
        transitionOperation(db, this.operationId, to, at, note);
        if (to !== 'applied-unverified') releaseLocks(db, this.operationId);
        return to;
      }
      if (statuses.includes('uncertain')) to = 'applied-unverified';
      else if (statuses.includes('rejected')) to = 'failed';
      else if (statuses.every((s) => s === 'succeeded')) to = 'completed';
      else throw new Error(`Operation ${this.operationId} has steps that were never attempted; finish them or abandon it before any is sent`);
      const note =
        to === 'completed'
          ? 'every step succeeded (recorded tracker responses)'
          : to === 'failed'
            ? 'the tracker rejected a step (recorded response)'
            : 'a step outcome is uncertain; reconcile against the tracker';
      transitionOperation(db, this.operationId, to, at, note);
      if ((UNFINISHED_STATUSES as readonly string[]).includes(to)) return to;
      releaseLocks(db, this.operationId);
      return to;
    });
    this.finished = true;
    this.journal._fault('after-final-commit', this.operationId);
    const backup = await this.boundary('final');
    const result: FinishResult = { operationId: this.operationId, status, backups: [...this.backups] };
    if (!backup.ok) result.finalBackupError = backup.error;
    return result;
  }
}
