// The application write gate (VERM-247, ADR-0015 D6 and §3 step 3, ADR-0014 §5).
//
// Every local write — the workspace store, memberships, Runway rows, sections
// and notes, per-workspace preferences, dismissals and board settings — runs
// through this one in-process gate. It extends the Runway write gate (VERM-82):
//
//   1. Serialization: operations run one at a time, in arrival order, so a
//      write arriving while a snapshot import, an export or a coordinated
//      operation holds the gate waits until it finishes. A gate operation that
//      itself writes (a nested run, in the same async context) runs inline,
//      inside the outer turn, instead of waiting behind itself.
//   2. Lock check, inside the gate, immediately before the write: a write to a
//      workspace that holds a `workspace_lock` is refused with a message
//      naming the operation. A write that names no workspace (a snapshot
//      import, Markdown Apply) is checked against every workspace.
//   3. Fail closed (ADR-0014 §5): when the lock state cannot be established
//      independently of a damaged or unavailable journal — no state database,
//      unreadable or damaged lock records, a recovery in progress — the write
//      is refused. An unreadable lock counts as held; a lock is never
//      bypassed because the journal is damaged.
//
// Writes that touch no workspace (an application-wide setting) pass the gate
// in turn without a lock check, so Settings stays usable when the state
// database is damaged.
//
// Acquisition order (VERM-247 corrections): the application write gate is
// always taken before the state store's internal queue, never after it.
// Database recovery (restore, salvage, start new) takes the gate exclusively
// and only then enters the store's queue (StateStore `writeGate`), so no
// application write, snapshot replacement, Markdown Apply or settings write
// overlaps a database replacement. Nothing running inside the store's queue
// acquires the gate, and a recovery requested from inside a gate turn or
// the store's queue is refused rather than nested. Coordinated operations
// (I4b) must take the gate the same way, through `exclusive`.
//
// Ownership lifecycle: each turn has its own ownership record, active from
// the moment the turn starts until its operation settles (resolved, rejected
// or thrown). A callback that inherits the async context of a finished turn
// (a timer, an un-awaited promise) sees an inactive record and is treated
// as having no ownership: it queues for a new turn and repeats every lock
// check. Awaited nested writes run inline in the active turn, and a nested
// `run` still checks its own scope's locks.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkspaceLockState } from './stateDb';

/** What a write may change: named workspaces, every workspace, or none. */
export type WriteScope = { workspaces: readonly string[] } | 'all' | 'none';

/** Where the gate reads workspace locks; null when no state database is open. */
export type LockSource = () => { lockState(workspaceId?: string): WorkspaceLockState } | null;

export type WriteRefusalCode = 'workspace-locked' | 'state-unavailable';

/** A write refused at the gate; nothing was changed. */
export class WorkspaceWriteRefusedError extends Error {
  readonly code: WriteRefusalCode;
  readonly workspaceId: string | null;
  readonly operationId: string | null;

  constructor(code: WriteRefusalCode, message: string, workspaceId: string | null, operationId: string | null) {
    super(message);
    this.name = 'WorkspaceWriteRefusedError';
    this.code = code;
    this.workspaceId = workspaceId;
    this.operationId = operationId;
  }
}

const NO_STATE_DATABASE =
  'The state database is not open, so whether a workspace is locked by an unfinished operation cannot be established';

/**
 * The refusal for one lock state, or null when the write may go ahead.
 * `workspaceId` undefined means every workspace.
 */
export function lockRefusal(state: WorkspaceLockState, workspaceId: string | undefined): WorkspaceWriteRefusedError | null {
  if (state.state === 'unlocked') return null;
  const which = workspaceId === undefined ? 'every workspace' : `workspace ${workspaceId}`;
  if (state.state === 'locked') {
    return new WorkspaceWriteRefusedError(
      'workspace-locked',
      `This change to ${which} was refused: it is locked by unfinished operation ${state.operationId} (${state.reason}). ` +
        'Finish or resolve that operation first. Nothing was changed.',
      workspaceId ?? null,
      state.operationId,
    );
  }
  return new WorkspaceWriteRefusedError(
    'state-unavailable',
    `This change to ${which} was refused: ${state.reason}. Nothing was changed.`,
    workspaceId ?? null,
    null,
  );
}

/** One turn's ownership record; inactive once the turn's operation settles. */
interface Turn {
  readonly gate: ApplicationWriteGate;
  active: boolean;
}

export class ApplicationWriteGate {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly turn = new AsyncLocalStorage<Turn>();

  constructor(private readonly locks: LockSource) {}

  /** Whether the caller is running inside this gate's active turn (an inherited, finished turn does not count). */
  inside(): boolean {
    const t = this.turn.getStore();
    return t?.gate === this && t.active;
  }

  /** Queues `operation` for a new turn, whose ownership ends when it settles. */
  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(() => {
      const turn: Turn = { gate: this, active: true };
      return this.turn.run(turn, async () => {
        try {
          return await operation();
        } finally {
          turn.active = false;
        }
      });
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  /**
   * Throws WorkspaceWriteRefusedError unless every workspace in `scope` can
   * be shown to be unlocked. For callers already inside the gate that learn
   * their scope only while they run (a settings change that touches some
   * workspaces' entries).
   */
  assertWritable(scope: WriteScope): void {
    if (scope === 'none') return;
    const ids: Array<string | undefined> = scope === 'all' ? [undefined] : [...new Set(scope.workspaces)];
    if (ids.length === 0) return;
    let source: ReturnType<LockSource>;
    try {
      source = this.locks();
    } catch {
      source = null;
    }
    for (const id of ids) {
      let state: WorkspaceLockState;
      if (!source) {
        state = { state: 'unknown', reason: NO_STATE_DATABASE };
      } else {
        try {
          state = source.lockState(id);
        } catch {
          state = { state: 'unknown', reason: 'The workspace locks cannot be read, so every workspace counts as locked' };
        }
      }
      const refusal = lockRefusal(state, id);
      if (refusal) throw refusal;
    }
  }

  /**
   * Runs `operation` in its turn, after checking `scope`'s locks inside the
   * turn. Rejects with WorkspaceWriteRefusedError, having run nothing, when a
   * lock is held or cannot be established.
   */
  run<T>(operation: () => T | Promise<T>, scope: WriteScope = 'all'): Promise<T> {
    const checked = () => {
      this.assertWritable(scope);
      return operation();
    };
    if (this.inside()) {
      // Nested: the outer turn already holds the gate.
      try {
        return Promise.resolve(checked());
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return this.enqueue(checked);
  }

  /**
   * Runs `operation` in its turn with no lock check: for reads that must see
   * a consistent state (an import preview's warnings), and for the operation
   * that owns the locks (a coordinated operation and its recovery).
   */
  exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.inside()) {
      try {
        return Promise.resolve(operation());
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return this.enqueue(operation);
  }
}

// ─── The application's one gate ─────────────────────────────────────────────

let lockSource: LockSource = () => null;

/** Points the gate at the state database (main/ipc.ts, once it is open). */
export function setWriteGateLockSource(source: LockSource): void {
  lockSource = source;
}

/** The one application write gate. */
export const applicationWriteGate = new ApplicationWriteGate(() => lockSource());
