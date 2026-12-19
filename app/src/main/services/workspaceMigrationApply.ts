// Moving workspaces to this computer: apply, verification, commit point and
// crash recovery (VERM-252, ADR-0015 D8 step 5 and D13).
//
// The move is one coordinated local operation (`local.workspace-migration`,
// VERM-244), run from the verified migration source the preview was built
// from (VERM-251), never from a second read of YouTrack:
//
//   1. Intent, the before-images ("absent from this computer") and the
//      after-images, and a lock on every selected workspace, in one state
//      transaction; then the boundary backup. Nothing starts unless all of
//      that is written and verified.
//   2. State step: the selected workspaces are written in the `migrating`
//      state, with their IDs, memberships and dismissals exactly as the
//      source holds them. `migrating` rows are never shown or activated.
//   3. Verification: every written row is read back and compared with the
//      source's document. A mismatch stops before the commit point, with the
//      locks kept for Kevin's decision.
//   4. Commit point: `workspace-storage.json` is replaced atomically with
//      schema 2, mode `machine-local`, the minimum build and this operation's
//      ID. Until then the computer is in its old mode; from then on it reads
//      workspaces from its own state database.
//   5. One state transaction: the workspaces flip to `ready`, invalid
//      documents are quarantined, the state database's minimum build is
//      raised, the operation becomes `completed` and its locks are released.
//
// Recovery after an interruption, at the next start:
//   - before the commit point (the storage file does not name this
//     operation): the computer is in its old mode. Kevin chooses Complete
//     (the remaining steps, verified again before the commit point), Discard
//     (the written rows removed; the storage file left as it was) or Leave
//     unresolved. Nothing runs without his choice.
//   - after it: the rows are verified against the source and the bookkeeping
//     is finished. That is verification, not replay: it runs only when every
//     step's own evidence shows it applied, so nothing is written but the
//     final transaction. If verification fails, only Leave unresolved is
//     offered; the moved workspaces stay hidden and locked, so configuration
//     writes stay refused.
//
// No article is read or written here: everything comes from the migration
// source. No Electron import, so it runs under vitest.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Dismissals } from '../../shared/boardConfig';
import {
  MIGRATION_MANIFEST_SEAL_FILE,
  MIGRATION_SOURCE_DIRNAME,
  RECOVERY_AFTER_COMMIT,
  RECOVERY_BEFORE_COMMIT,
  selectionSummary,
  type DiscoveredWorkspace,
  type MigrationCounts,
  type MigrationRecoveryAction,
  type MigrationRecoveryStatus,
  type MigrationSelection,
  type MigrationSourceManifest,
  type SourceArticle,
} from '../../shared/machineLocalMigration';
import { DATA_BUILD, machineLocalStorageState, parseLocalStorageState } from '../../shared/storageActivation';
import { stableStringify } from '../../shared/workspaceMerge';
import { parseWorkspaceDocument, type WorkspaceValidationError } from '../../shared/workspaceSchema';
import { writeFileAtomic } from './atomicFile';
import {
  canonicalJson,
  CoordinatedOperations,
  CoordinatedStepError,
  RecoveryRefusedError,
  type CoordinatedBeginInput,
  type CoordinatedFaults,
  type CoordinatedHooks,
  type CoordinatedInspection,
  type ItemRef,
  type ItemValue,
  type ItemWrite,
  type PreferenceParticipant,
  type StateParticipant,
} from './coordinatedOperation';
import { migrationPreflight, type PreflightFacts } from './migrationSource';
import { JournalRefusedError, type OperationJournal } from './operationJournal';
import { recordMinimumBuildIn } from './stateDb';
import { timerWorklogBlockers, type StateStore } from './stateStore';
import { getWorkspaceIn, quarantineWorkspaceIn, setWorkspaceStateIn, storedFormOf, type QuarantineInput } from './workspaceStore';

export const MIGRATION_KIND = 'local.workspace-migration';
/** The state item of a moved workspace: its row, state, origin and dismissals. */
export const WORKSPACE_ITEM = 'workspace';
/** The commit point's item: the whole storage file. */
export const STORAGE_ITEM = 'workspace-storage.json';

const SOURCE_ID = /^migration-source-[A-Za-z0-9-]{1,80}-\d{8}T\d{6}Z$/;

/** The migration source directory for an ID, or null when the ID is not one (never a path). */
export function migrationSourceDir(dataDir: string, sourceId: string): string | null {
  return SOURCE_ID.test(sourceId) ? join(dataDir, MIGRATION_SOURCE_DIRNAME, sourceId) : null;
}

/** SHA-256 of the source's manifest seal: the "staged input" Complete checks again. */
export function sourceSealSha256(dir: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(join(dir, MIGRATION_MANIFEST_SEAL_FILE))).digest('hex');
  } catch {
    return null;
  }
}

// ─── Participants ───────────────────────────────────────────────────────────

interface RowValue {
  state: string;
  origin: string | null;
  document: unknown;
  /** [issue ID, week], sorted by issue ID. */
  dismissals: [string, string][];
}

function dismissalPairs(d: Dismissals): [string, string][] {
  return Object.values(d)
    .map((x): [string, string] => [x.issueId, x.dismissedWeekOf])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The value a moved workspace's row holds once step 1 has written it. */
export function migratingRowImage(raw: unknown, operationId: string): { id: string; value: string } {
  const form = storedFormOf(raw);
  const value: RowValue = { state: 'migrating', origin: operationId, document: JSON.parse(form.document), dismissals: dismissalPairs(form.dismissals) };
  return { id: form.id, value: canonicalJson(value) };
}

/**
 * Workspace rows as whole items: read as {state, origin, document,
 * dismissals}; written by replacing the row and its dismissals, or removing
 * both (null). Runs inside the journal's transaction.
 */
export function workspaceRowParticipant(clock: () => Date = () => new Date()): StateParticipant {
  const keyOk = (i: ItemRef) => {
    if (i.key !== WORKSPACE_ITEM) throw new Error(`Not a workspace row item: ${JSON.stringify(i.key)}`);
  };
  return {
    read(db, items) {
      return items.map((i): ItemValue => {
        keyOk(i);
        const row = db.prepare('SELECT document, state, origin_operation_id FROM workspace WHERE id = ?').get(i.workspaceId) as
          | { document: string; state: string; origin_operation_id: string | null }
          | undefined;
        if (!row) return null;
        const dismissals = (db.prepare('SELECT issue_id, dismissed_week_of FROM workspace_dismissal WHERE workspace_id = ? ORDER BY issue_id').all(i.workspaceId) as {
          issue_id: string;
          dismissed_week_of: string;
        }[]).map((d): [string, string] => [d.issue_id, d.dismissed_week_of]);
        const value: RowValue = { state: row.state, origin: row.origin_operation_id, document: JSON.parse(row.document), dismissals };
        return canonicalJson(value);
      });
    },
    write(db, items) {
      const at = clock().toISOString();
      for (const i of items) {
        keyOk(i);
        db.prepare('DELETE FROM workspace_dismissal WHERE workspace_id = ?').run(i.workspaceId);
        db.prepare('DELETE FROM workspace WHERE id = ?').run(i.workspaceId);
        if (i.value === null) continue;
        const v = JSON.parse(i.value) as RowValue;
        db.prepare('INSERT INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(
          i.workspaceId,
          JSON.stringify(v.document),
          v.state,
          v.origin,
          at,
        );
        const insert = db.prepare('INSERT INTO workspace_dismissal (workspace_id, issue_id, dismissed_week_of) VALUES (?, ?, ?)');
        for (const [issue, week] of v.dismissals) insert.run(i.workspaceId, issue, week);
      }
    },
  };
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not supported on every platform (Windows); the rename itself is atomic.
  }
}

/**
 * The storage file as one item (the commit point): its whole JSON value, or
 * null when it does not exist. Written by one atomic replacement; null
 * removes it. A file that is not JSON cannot be read, so no evidence is
 * taken from it.
 */
export function storageFileParticipant(file: string, afterWrite: () => void = () => undefined): PreferenceParticipant {
  return {
    read(items) {
      if (items.some((i) => i.key !== STORAGE_ITEM)) throw new Error('Not the storage file item');
      if (!existsSync(file)) return items.map(() => null);
      const value = canonicalJson(JSON.parse(readFileSync(file, 'utf8')));
      return items.map(() => value);
    },
    async apply(items: readonly ItemWrite[]) {
      if (items.length !== 1 || items[0].key !== STORAGE_ITEM) throw new Error('The storage file is written as one item');
      const value = items[0].value;
      try {
        if (value === null) {
          rmSync(file, { force: true });
          fsyncDir(dirname(file));
        } else {
          await writeFileAtomic(file, JSON.stringify(JSON.parse(value), null, 2), { mode: 0o600 });
        }
      } finally {
        afterWrite();
      }
    },
  };
}

// ─── The plan ───────────────────────────────────────────────────────────────

/** Everything the move applies, from the verified source alone. */
export interface MigrationSourceView {
  dir: string;
  manifest: MigrationSourceManifest;
  articles: SourceArticle[];
  workspaces: DiscoveredWorkspace[];
}

export interface MigrationPlan {
  operationId: string;
  begin: CoordinatedBeginInput;
  /** Each selected workspace's document from the source, as parsed now. */
  expected: Map<string, unknown>;
  quarantine: QuarantineInput[];
  counts: MigrationCounts;
  selected: string[];
  activeWorkspaceId: string;
}

/** The raw document a discovered workspace came from: the article text (per-workspace), or the built document (legacy). */
function rawOf(view: MigrationSourceView, w: DiscoveredWorkspace): unknown {
  if (view.manifest.storageMode === 'per-workspace') {
    const article = view.articles.find((a) => a.role === 'workspace' && a.articleId === w.source);
    if (article) return article.content;
  }
  return w.document;
}

function quarantineInputs(view: MigrationSourceView, ids: readonly string[], operationId: string): QuarantineInput[] {
  return ids.map((id) => {
    const w = view.workspaces.find((x) => x.workspaceId === id);
    const errors: WorkspaceValidationError[] = [...(w?.errors ?? [])];
    if (w?.message && !errors.some((e) => e.message === w.message)) errors.push({ path: '', code: 'invalid', message: w.message });
    // The article text when there is exactly one; otherwise what is known of it (the source keeps the rest).
    const article = w ? view.articles.find((a) => a.role === 'workspace' && a.articleId === w.source) : undefined;
    const raw = article ? article.content : { workspaceId: id, name: w?.name ?? '', source: w?.source ?? '' };
    return { raw, source: 'migration', errors, originOperationId: operationId };
  });
}

/**
 * The coordinated operation for `selection`: step 1 writes each selected
 * workspace `migrating`; step 2 is the commit point. The storage file's
 * item is attributed to the active workspace, which is always selected.
 */
export function planMigration(view: MigrationSourceView, selection: MigrationSelection, activeWorkspaceId: string, operationId: string, now: Date, dataBuild: number = DATA_BUILD): MigrationPlan {
  if (!selection.selected.includes(activeWorkspaceId)) throw new Error('The active workspace is always moved.');
  const seal = sourceSealSha256(view.dir);
  if (!seal) throw new Error('The migration source has no readable seal.');
  const expected = new Map<string, unknown>();
  const rows: ItemWrite[] = selection.selected.map((id) => {
    const w = view.workspaces.find((x) => x.workspaceId === id);
    if (!w?.document) throw new Error(`Workspace ${id} has no valid document in the migration source.`);
    const raw = rawOf(view, w);
    const image = migratingRowImage(raw, operationId);
    if (image.id !== id) throw new Error(`The source's document for ${id} names ${image.id}.`);
    expected.set(id, raw);
    return { workspaceId: id, key: WORKSPACE_ITEM, value: image.value };
  });
  const storage = canonicalJson(machineLocalStorageState(operationId, now.toISOString(), dataBuild));
  const counts = { selected: selection.selected.length, preserved: selection.preserved.length, quarantined: selection.quarantined.length };
  return {
    operationId,
    expected,
    counts,
    selected: [...selection.selected],
    activeWorkspaceId,
    quarantine: quarantineInputs(view, selection.quarantined, operationId),
    begin: {
      operationId,
      kind: MIGRATION_KIND,
      workspaceIds: selection.selected,
      change: {
        sourceId: view.manifest.sourceId,
        storageMode: view.manifest.storageMode,
        activeWorkspaceId,
        selected: selection.selected,
        preserved: selection.preserved,
        quarantined: selection.quarantined,
        summary: selectionSummary(selection),
      },
      stagedInputSha256: seal,
      steps: [
        { store: 'state', description: 'the selected workspaces, written in the migrating state with their dismissals', writes: rows },
        { store: 'preferences', description: 'workspace-storage.json replaced with machine-local storage (the commit point)', writes: [{ workspaceId: activeWorkspaceId, key: STORAGE_ITEM, value: storage }] },
      ],
    },
  };
}

// ─── Verification and the final transaction ─────────────────────────────────

/** Problems with the moved rows against the source; empty when every row verifies. */
export function verifyMovedRowsIn(db: DatabaseSync, operationId: string, expected: ReadonlyMap<string, unknown>, state: 'migrating' | 'ready' = 'migrating'): string[] {
  const problems: string[] = [];
  for (const [id, raw] of expected) {
    const read = getWorkspaceIn(db, id);
    if (!read) {
      problems.push(`workspace ${id} is not on this computer`);
      continue;
    }
    if (!read.ok) {
      problems.push(`workspace ${id} does not validate: ${read.invalid.errors[0]?.message ?? 'invalid'}`);
      continue;
    }
    if (read.workspace.state !== state) problems.push(`workspace ${id} is ${read.workspace.state}, not ${state}`);
    if (read.workspace.originOperationId !== operationId) problems.push(`workspace ${id} was not written by this move`);
    const source = parseWorkspaceDocument(raw);
    if (!source.ok) {
      problems.push(`the source's document for ${id} no longer validates`);
      continue;
    }
    // The stored document is read back with its dismissals, so they are compared too.
    if (stableStringify(read.workspace.document) !== stableStringify(source.document)) problems.push(`workspace ${id} differs from the migration source`);
  }
  const extra = (db.prepare("SELECT id FROM workspace WHERE origin_operation_id = ?").all(operationId) as { id: string }[]).filter((r) => !expected.has(r.id));
  for (const r of extra) problems.push(`workspace ${r.id} was written by this move but not selected`);
  return problems;
}

/**
 * The move's last writes, inside the transaction that completes it: verify
 * the rows once more, flip them to `ready`, quarantine the invalid documents
 * (once), and raise the database's minimum build. A throw writes nothing.
 */
export function finishMoveIn(db: DatabaseSync, plan: Pick<MigrationPlan, 'operationId' | 'expected' | 'quarantine'>, at: string, dataBuild: number = DATA_BUILD): void {
  const problems = verifyMovedRowsIn(db, plan.operationId, plan.expected);
  if (problems.length > 0) throw new Error(`The moved workspaces did not verify against the migration source: ${problems.join('; ')}`);
  for (const id of plan.expected.keys()) {
    const read = getWorkspaceIn(db, id);
    if (!read?.ok) throw new Error(`workspace ${id} cannot be read`);
    setWorkspaceStateIn(db, id, 'ready', at, { expectedRevision: read.workspace.revision, originOperationId: plan.operationId });
  }
  const done = db.prepare('SELECT COUNT(*) AS n FROM quarantined_workspace WHERE origin_operation_id = ?').get(plan.operationId) as { n: number };
  if (Number(done.n) === 0) for (const q of plan.quarantine) quarantineWorkspaceIn(db, q, at);
  recordMinimumBuildIn(db, dataBuild, new Date(at));
}

// ─── The service ────────────────────────────────────────────────────────────

/** e2e and harness kill points, at each step boundary (VERM-252). */
/**
 * What Complete must check again before an interrupted move crosses its
 * commit point: the move's own preflight (D8 step 1), read now. Gathered by
 * the main process inside the application write gate's exclusive turn.
 */
export interface PrecommitFacts {
  local: PreflightFacts['local'];
  /** A timer is running, or a running timer's checkpoint is on disk. */
  timerRunning: boolean;
  /** Held or uncertain worklogs (the timer safeguard). */
  timerBlockers: string[];
  journal: PreflightFacts['journal'];
  unfinished: PreflightFacts['unfinished'];
  /** workspace-storage.json differs from the one the migration source saved. */
  storageFileChanged: boolean;
  /** The active workspace stored on this computer now; '' when none is stored. */
  activeWorkspaceId: string;
}

/**
 * The facts, read now from this computer: workspace-storage.json against the
 * copy the migration source saved, the running timer's checkpoint
 * (`timer-state.json`) and held or uncertain worklogs, the state database and
 * its unfinished operations, and the stored active workspace.
 * `timerRunning` is the window's own knowledge of a running timer.
 */
export function readPrecommitFacts(dataDir: string, store: StateStore, view: MigrationSourceView, timerRunning: boolean): PrecommitFacts {
  const storageFile = join(dataDir, 'workspace-storage.json');
  let bytes: Buffer | null = null;
  let unreadable = false;
  try {
    bytes = existsSync(storageFile) ? readFileSync(storageFile) : null;
  } catch {
    unreadable = true;
  }
  const raw = bytes === null ? null : bytes.toString('utf8');
  let local: PrecommitFacts['local'];
  try {
    const parsed = parseLocalStorageState(raw);
    local = { mode: parsed.state.mode, corrupt: unreadable || parsed.corrupt };
  } catch {
    local = { mode: 'legacy', corrupt: true };
  }
  const saved = view.manifest.files.find((f) => f.name === 'workspace-storage.json');
  const now = bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
  const storageFileChanged = !saved || (saved.present ? now !== saved.sha256 : now !== null);
  let activeWorkspaceId: string;
  try {
    const v = JSON.parse(readFileSync(join(dataDir, 'active-workspace.json'), 'utf8')) as { activeWorkspaceId?: unknown };
    activeWorkspaceId = typeof v.activeWorkspaceId === 'string' ? v.activeWorkspaceId : '';
  } catch {
    activeWorkspaceId = '';
  }
  const status = store.status();
  return {
    local,
    timerRunning: timerRunning || existsSync(join(dataDir, 'timer-state.json')),
    timerBlockers: timerWorklogBlockers(dataDir, 'completing the move'),
    journal: status.state === 'ready' ? { state: 'ready' } : { state: status.state, detail: status.detail },
    unfinished: store.unfinishedState(),
    storageFileChanged,
    activeWorkspaceId,
  };
}

/**
 * Every reason Complete may not carry an interrupted move across its commit
 * point now. Reuses the move's preflight; the move's own operation is not
 * "another unfinished operation". Empty means Complete may run. Changes nothing.
 */
export function precommitRefusals(
  f: PrecommitFacts,
  move: { operationId: string; selected: readonly string[]; activeWorkspaceId: string },
): string[] {
  const unfinished: PreflightFacts['unfinished'] =
    f.unfinished.state === 'known' ? { state: 'known', operations: f.unfinished.operations.filter((o) => o.operationId !== move.operationId) } : f.unfinished;
  const out: string[] = [];
  if (f.timerRunning) out.push('a timer is running: stop it (and log or discard its time) first');
  for (const r of migrationPreflight({ local: f.local, timerBlockers: f.timerBlockers, journal: f.journal, unfinished, youtrackConfigured: true })) {
    out.push(r.message.replace(/\.$/, ''));
  }
  if (!f.local.corrupt && f.local.mode !== 'machine-local' && f.storageFileChanged) {
    out.push('workspace-storage.json changed since the migration source was saved, so the storage this move started from is not certain');
  }
  const active = f.activeWorkspaceId || move.activeWorkspaceId;
  if (!move.selected.includes(active)) {
    out.push(`the active workspace is now ${active}, which this move does not bring to this computer: switch to ${move.activeWorkspaceId} first`);
  }
  return out;
}

export const MIGRATION_KILL_POINTS = ['before-rows', 'after-rows', 'before-commit', 'after-commit', 'before-final'] as const;
export type MigrationKillPoint = (typeof MIGRATION_KILL_POINTS)[number];

export interface WorkspaceMigrationDeps {
  store: StateStore;
  journal: OperationJournal;
  dataDir: string;
  /** workspace-storage.json */
  storageFile: string;
  /** Called after the storage file is replaced or removed (the main process's cache). */
  onStorageWritten?: () => void;
  /** Reads and verifies a source, and discovers its workspaces (the preview's own discovery). */
  loadSource: (dir: string) => Promise<{ ok: true; view: MigrationSourceView } | { ok: false; message: string }>;
  /** Called at a kill point (e2e and the harness); a throw or a process kill there simulates the crash. */
  kill?: (point: MigrationKillPoint) => void;
  now?: () => Date;
  /** This build's DATA_BUILD; the harness raises it to see the minimum build recorded. */
  dataBuild?: number;
  /** Complete's safeguard before the commit point (the move's preflight, read now). */
  precommitFacts: (view: MigrationSourceView) => Promise<PrecommitFacts>;
}

type Intent = { change?: { change?: { sourceId?: string; activeWorkspaceId?: string; selected?: string[]; preserved?: string[]; quarantined?: string[] } } };

export class WorkspaceMigration {
  constructor(private readonly deps: WorkspaceMigrationDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private coordinator(): CoordinatedOperations {
    const kill = this.deps.kill;
    const faults: CoordinatedFaults | undefined = kill
      ? {
          'before-apply': ({ stepNo }) => kill(stepNo === 1 ? 'before-rows' : 'before-commit'),
          'after-apply': ({ stepNo }) => kill(stepNo === 1 ? 'after-rows' : 'after-commit'),
        }
      : undefined;
    return new CoordinatedOperations(
      this.deps.journal,
      this.deps.store,
      { state: workspaceRowParticipant(() => this.now()), preferences: storageFileParticipant(this.deps.storageFile, this.deps.onStorageWritten) },
      // Every local write path checks the workspace locks inside the application write gate (VERM-247).
      { writeGateEnforced: true, faults },
    );
  }

  private hooks(plan: Pick<MigrationPlan, 'operationId' | 'expected' | 'quarantine'>): CoordinatedHooks {
    return {
      beforeStep: async (stepNo) => {
        if (stepNo !== 2) return;
        // Verified against the source before the commit point.
        const problems = await this.deps.journal._read('Verifying the moved workspaces', (db) => verifyMovedRowsIn(db, plan.operationId, plan.expected));
        if (problems.length > 0) throw new Error(`the moved workspaces did not verify against the migration source (${problems.join('; ')}); this computer keeps its old storage`);
      },
      withinCompletion: (db, at) => {
        this.deps.kill?.('before-final');
        finishMoveIn(db, plan, at, this.deps.dataBuild);
      },
    };
  }

  /** Applies a planned move. Runs inside the application write gate's exclusive turn (the caller's). */
  async apply(view: MigrationSourceView, selection: MigrationSelection, activeWorkspaceId: string, operationId: string): Promise<{ ok: true; counts: MigrationCounts } | { ok: false; message: string; operationId?: string }> {
    let plan: MigrationPlan;
    try {
      plan = planMigration(view, selection, activeWorkspaceId, operationId, this.now(), this.deps.dataBuild);
    } catch (err) {
      return { ok: false, message: `Nothing was changed: ${(err as Error).message}` };
    }
    // A moved workspace starts absent from this computer: that is its before-image.
    const present = await this.deps.journal._read('Checking for workspaces already on this computer', (db) =>
      selection.selected.filter((id) => db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(id) !== undefined),
    );
    if (present.length > 0) return { ok: false, message: `Nothing was changed: ${present.join(', ')} already ${present.length === 1 ? 'is' : 'are'} on this computer.` };
    const coord = this.coordinator();
    let handle;
    try {
      handle = await coord.begin(plan.begin);
    } catch (err) {
      return { ok: false, message: err instanceof JournalRefusedError ? err.message : `The move did not start, and nothing was changed: ${(err as Error).message}` };
    }
    try {
      const r = await handle.run(this.hooks(plan));
      if (r.status !== 'completed') return { ok: false, operationId, message: `The move stopped (${r.status}). The moved workspaces stay hidden and locked until you decide how to recover.` };
      return { ok: true, counts: plan.counts };
    } catch (err) {
      const status = err instanceof CoordinatedStepError ? err.status : 'applying';
      if (status === 'failed') return { ok: false, operationId, message: `The move did not apply, and nothing was changed: ${(err as Error).message}` };
      return { ok: false, operationId, message: `The move stopped: ${(err as Error).message} The moved workspaces stay hidden and locked until you decide how to recover.` };
    }
  }

  /** The source, plan and committed state of a recorded move, read again from disk. */
  private async recorded(inspection: CoordinatedInspection): Promise<{ committed: boolean; plan: MigrationPlan | null; seal: string | null; view: MigrationSourceView | null; problems: string[] }> {
    const op = await this.deps.journal.get(inspection.operationId);
    const change = (op?.intent as Intent | null)?.change?.change;
    const problems: string[] = [];
    let committed = false;
    try {
      const raw = existsSync(this.deps.storageFile) ? readFileSync(this.deps.storageFile, 'utf8') : null;
      const local = parseLocalStorageState(raw);
      committed = local.state.mode === 'machine-local' && local.state.operationId === inspection.operationId;
    } catch (err) {
      problems.push(`workspace-storage.json cannot be read: ${(err as Error).message}`);
    }
    const dir = change?.sourceId ? migrationSourceDir(this.deps.dataDir, change.sourceId) : null;
    if (!dir || !change?.activeWorkspaceId || !Array.isArray(change.selected)) return { committed, plan: null, seal: null, view: null, problems: [...problems, 'the move does not record its migration source'] };
    const loaded = await this.deps.loadSource(dir);
    if (!loaded.ok) return { committed, plan: null, seal: null, view: null, problems: [...problems, `its migration source does not verify: ${loaded.message}`] };
    try {
      const plan = planMigration(
        loaded.view,
        { selected: change.selected, preserved: change.preserved ?? [], quarantined: change.quarantined ?? [] },
        change.activeWorkspaceId,
        inspection.operationId,
        this.now(),
      );
      return { committed, plan, seal: sourceSealSha256(dir), view: loaded.view, problems };
    } catch (err) {
      return { committed, plan: null, seal: null, view: null, problems: [...problems, (err as Error).message] };
    }
  }

  /** Every interrupted move, as Kevin sees it; the first one decides the dialog. */
  async status(): Promise<MigrationRecoveryStatus> {
    const all = await this.coordinator().awaitingRecovery();
    const ins = all.find((i) => i.kind === MIGRATION_KIND);
    if (!ins) return { state: 'none' };
    const { committed, plan, seal, view, problems } = await this.recorded(ins);
    const fresh = await this.coordinator().inspect(ins.operationId, seal ?? undefined);
    const extra = [...problems, ...fresh.imageProblems, ...fresh.conflicts.map((c) => `${c.workspaceId} ${c.key}: ${c.detail}`)];
    let rowProblems: string[] = [];
    if (plan) {
      rowProblems = await this.deps.journal._read('Verifying the moved workspaces', (db) => verifyMovedRowsIn(db, ins.operationId, plan.expected));
    }
    const options: Record<MigrationRecoveryAction, { offered: boolean; reasons: string[] }> = {
      complete: { ...fresh.options.complete, reasons: [...fresh.options.complete.reasons] },
      discard: { ...fresh.options.discard, reasons: [...fresh.options.discard.reasons] },
      leave: { offered: true, reasons: [] },
    };
    if (!plan) {
      options.complete = { offered: false, reasons: [...options.complete.reasons, ...problems] };
    }
    if (!committed && plan && view) {
      // Before the commit point, Complete crosses it: the move's preflight
      // must hold again now (VERM-252). Discard and Leave unresolved keep
      // their own evidence rules.
      let refusals: string[];
      try {
        refusals = precommitRefusals(await this.deps.precommitFacts(view), {
          operationId: ins.operationId,
          selected: plan.selected,
          activeWorkspaceId: plan.activeWorkspaceId,
        });
      } catch (err) {
        refusals = [`the move's safeguards could not be checked: ${(err as Error).message}`];
      }
      if (refusals.length > 0) options.complete = { offered: false, reasons: [...options.complete.reasons, ...refusals] };
    }
    if (committed) {
      // After the commit point: verified, never replayed or undone here.
      options.discard = { offered: false, reasons: ['this computer already uses its own workspace storage; the way back is Restore to before migration'] };
      const allApplied = fresh.steps.every((s) => s.applied === true);
      const reasons = [...options.complete.reasons];
      if (!allApplied) reasons.push('not every step shows its evidence, so finishing would mean writing again');
      if (rowProblems.length > 0) reasons.push(`the moved workspaces do not verify (${rowProblems.join('; ')})`);
      options.complete = { offered: reasons.length === 0, reasons };
    }
    return {
      state: 'needs-decision',
      operationId: ins.operationId,
      committed,
      workspaces: fresh.workspaces,
      steps: fresh.steps.map((s) => ({ stepNo: s.stepNo, description: s.description, applied: s.applied, evidence: s.evidence })),
      problems: [...extra, ...(committed ? rowProblems : [])],
      unfinishedAction: fresh.unfinishedAction ? { kind: fresh.unfinishedAction.kind, appliedSteps: fresh.unfinishedAction.appliedSteps } : null,
      options,
    };
  }

  /**
   * At startup, before any workspace is shown: a move interrupted after its
   * commit point is verified and its bookkeeping finished; anything else is
   * left for Kevin. Runs inside the application write gate's exclusive turn.
   */
  async startup(): Promise<MigrationRecoveryStatus> {
    const s = await this.status();
    if (s.state !== 'needs-decision' || !s.committed || !s.options.complete.offered) return s;
    const r = await this.decide(s.operationId, 'complete');
    if (!r.ok) return r.status;
    return {
      state: 'finished',
      operationId: s.operationId,
      message: 'Moving workspaces to this computer was interrupted after this computer switched to its own storage. The moved workspaces were verified against the migration source and the move was finished; nothing was applied again.',
    };
  }

  /** Kevin's decision on an interrupted move. Runs inside the application write gate's exclusive turn. */
  async decide(operationId: string, action: MigrationRecoveryAction): Promise<{ ok: true; status: MigrationRecoveryStatus; message: string } | { ok: false; message: string; status: MigrationRecoveryStatus }> {
    const s = await this.status();
    if (s.state !== 'needs-decision' || s.operationId !== operationId) return { ok: false, message: 'That move is no longer waiting for a decision.', status: s };
    const option = s.options[action];
    if (!option.offered) return { ok: false, message: `That choice is not available: ${option.reasons.join('; ')}.`, status: s };
    const coord = this.coordinator();
    try {
      if (action === 'leave') {
        await coord.leaveUnresolved(operationId, s.committed ? RECOVERY_AFTER_COMMIT : RECOVERY_BEFORE_COMMIT);
        return { ok: true, status: await this.status(), message: 'The move was left unresolved. The moved workspaces stay hidden and locked.' };
      }
      if (action === 'discard') {
        await coord.recover(operationId, 'discard');
        return { ok: true, status: await this.status(), message: 'The move was discarded: the moved workspaces were removed from this computer, which keeps its old storage.' };
      }
      const ins = await coord.inspect(operationId);
      const { plan, seal } = await this.recorded(ins);
      if (!plan || !seal) return { ok: false, message: 'Complete is not available: the migration source cannot be used.', status: s };
      await coord.recover(operationId, 'complete', { stagedInputSha256: seal, hooks: this.hooks(plan) });
      return { ok: true, status: await this.status(), message: 'The move was completed: this computer now keeps its workspaces itself.' };
    } catch (err) {
      const message = err instanceof RecoveryRefusedError ? err.message : `The recovery stopped: ${(err as Error).message}`;
      return { ok: false, message, status: await this.status().catch((): MigrationRecoveryStatus => ({ state: 'unavailable', message })) };
    }
  }
}
