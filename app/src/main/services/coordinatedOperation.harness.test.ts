// AI-151 harness for coordinated local operations (VERM-244, ADR-0015 D13).
//
// One operation changes three stores for two workspaces: the state database
// (a workspace document per workspace, one of them new), the Runway database
// (rows removed, moved and added) and a preferences file (a value changed,
// one added). Each case stops the work at a fault point, as a killed process
// would: the work ends there and the stores are abandoned without closing.
// Fresh stores then open the same data directory, as the next start would:
// the journal settles interrupted operations, the coordinator inspects the
// evidence, and the case runs Kevin's decision (Complete or Discard), itself
// interrupted at every recovery fault point in some cases, including Complete
// interrupted then Discard chosen, and the reverse.
//
// Pass: every case ends with every store equal to the before-image or the
// after-image (by value, with no duplicate rows), the operation final, and
// its locks released — or, for the not-offered cases, refused with the
// locks kept. Failure: non-zero exit with the case, expected, observed and
// the journal's records in the evidence directory
// (VERMILIAN_COORD_EVIDENCE_DIR, or a temporary directory it names). With the
// variable set, a passing run writes its summary there too.

import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CoordinatedOperations,
  RecoveryRefusedError,
  canonicalJson,
  jsonFilePreferenceParticipant,
  runwayParticipant,
  type CoordinatedFaultPoint,
  type CoordinatedStepPlan,
  type ItemRef,
  type ItemValue,
  type ItemWrite,
  type Participants,
  type StateParticipant,
} from './coordinatedOperation';
import { JournalRefusedError, OperationJournal, type JournalFaultPoint } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';

// ─── Evidence ───────────────────────────────────────────────────────────────

interface CaseRecord {
  case: string;
  passed: boolean;
  expected: unknown;
  observed: unknown;
  journal?: unknown;
}
const records: CaseRecord[] = [];
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const evidenceRoot = process.env.VERMILIAN_COORD_EVIDENCE_DIR ?? join(tmpdir(), 'vermilian-coordinated-harness-evidence');
const evidenceDir = join(evidenceRoot, stamp);

function verdict(name: string, expected: Record<string, unknown>, observed: Record<string, unknown>, journal?: unknown): void {
  const got = Object.fromEntries(Object.keys(expected).map((k) => [k, observed[k]]));
  const passed = JSON.stringify(expected) === JSON.stringify(got);
  records.push({ case: name, passed, expected, observed: got, journal });
  if (!passed) {
    mkdirSync(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `${name.replace(/[^a-z0-9]+/gi, '-')}.json`);
    writeFileSync(file, `${JSON.stringify({ case: name, expected, observed, journal }, null, 2)}\n`);
    console.error(`[coordinated harness] FAILED ${name}; evidence: ${file}`);
  }
  expect(got, name).toEqual(expected);
}

afterAll(() => {
  const failed = records.filter((r) => !r.passed);
  if (process.env.VERMILIAN_COORD_EVIDENCE_DIR || failed.length > 0) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, 'summary.json'),
      `${JSON.stringify({ harness: 'VERM-244 coordinated local operations', at: new Date().toISOString(), cases: records.length, failed: failed.length, results: records.map(({ journal: _j, ...r }) => r) }, null, 2)}\n`,
    );
    console.info(`[coordinated harness] ${records.length - failed.length}/${records.length} cases passed; evidence: ${evidenceDir}`);
  }
});

// ─── A process: stores, participants, coordinator ───────────────────────────

class Killed extends Error {
  constructor(readonly at: string) {
    super(`killed at ${at}`);
  }
}

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const c of cleanups.splice(0)) c();
});

/** The state participant: a test table of workspace documents in the state database. */
const docs: StateParticipant = {
  read(db: DatabaseSync, items: readonly ItemRef[]): ItemValue[] {
    return items.map((i) => {
      const r = db.prepare('SELECT doc FROM test_workspace WHERE workspace_id = ? AND item_key = ?').get(i.workspaceId, i.key) as { doc: string } | undefined;
      return r ? r.doc : null;
    });
  },
  write(db: DatabaseSync, items: readonly ItemWrite[]): void {
    for (const i of items) {
      db.prepare('DELETE FROM test_workspace WHERE workspace_id = ? AND item_key = ?').run(i.workspaceId, i.key);
      if (i.value !== null) db.prepare('INSERT INTO test_workspace (workspace_id, item_key, doc) VALUES (?, ?, ?)').run(i.workspaceId, i.key, i.value);
    }
  },
};

interface Proc {
  store: StateStore;
  journal: OperationJournal;
  runway: DatabaseSync;
  coord: CoordinatedOperations;
}

function start(dataDir: string, faults: { journal?: JournalFaultPoint; coord?: CoordinatedFaultPoint; stepNo?: number } = {}, override: Partial<Participants> = {}): Proc {
  const store = new StateStore({ dataDir });
  const status = store.open();
  if (status.state !== 'ready') throw new Error(`store ${status.state}`);
  store.requireJournal('test').exec('CREATE TABLE IF NOT EXISTS test_workspace (workspace_id TEXT NOT NULL, item_key TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (workspace_id, item_key)) STRICT');
  const runway = openRunwayDb(join(dataDir, RUNWAY_DB_FILENAME));
  cleanups.push(() => {
    store.close();
    if (runway.isOpen) runway.close();
  });
  const kill = (at: string, stepNo?: number) => {
    if (faults.stepNo === undefined || stepNo === undefined || stepNo === faults.stepNo) throw new Killed(at);
  };
  const journal = new OperationJournal(store, faults.journal ? { faults: { [faults.journal]: (c: { stepNo?: number }) => kill(faults.journal!, c.stepNo) } } : {});
  const participants: Participants = {
    state: docs,
    runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
    preferences: jsonFilePreferenceParticipant(join(dataDir, 'preferences.json')),
    ...override,
  };
  const coord = new CoordinatedOperations(journal, store, participants, faults.coord ? { faults: { [faults.coord]: (c: { stepNo?: number }) => kill(faults.coord!, c.stepNo) } } : {});
  return { store, journal, runway, coord };
}

/** The next start: settles interrupted operations, as start-up does. */
async function restart(dataDir: string, faults: Parameters<typeof start>[1] = {}): Promise<Proc> {
  const p = start(dataDir, faults);
  await p.journal.settleInterrupted();
  return p;
}

// ─── The data ───────────────────────────────────────────────────────────────

const AT = '2026-12-14T10:00:00.000Z';
const item = (kind: string, position: number, text: string | null = null) => canonicalJson({ kind, position, depth: 0, text, added_at: AT, updated_at: AT });

function seed(dataDir: string): void {
  const p = start(dataDir);
  docs.write(p.store.requireJournal('seed'), [{ workspaceId: 'ws-a', key: 'doc', value: canonicalJson({ name: 'Alpha', revision: 1, projects: ['A'] }) }]);
  const ins = p.runway.prepare('INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)');
  ins.run('ws-a', 'yt:A-1', 'issue', 1, null, AT, AT);
  ins.run('ws-a', 'yt:A-2', 'issue', 2, null, AT, AT);
  ins.run('ws-a', 'sec:s1', 'section', 3, 'Later', AT, AT);
  ins.run('ws-c', 'yt:C-1', 'issue', 1, null, AT, AT); // not affected
  writeFileSync(join(dataDir, 'preferences.json'), `${JSON.stringify({ 'ws-a.sort': { key: 'rank' }, 'ws-c.sort': { key: 'title' } }, null, 2)}\n`);
  p.store.close();
  p.runway.close();
}

const PLAN: CoordinatedStepPlan[] = [
  {
    store: 'state',
    description: 'workspace documents',
    writes: [
      { workspaceId: 'ws-a', key: 'doc', value: canonicalJson({ name: 'Alpha', revision: 2, projects: ['A', 'B'] }) },
      { workspaceId: 'ws-b', key: 'doc', value: canonicalJson({ name: 'Beta', revision: 1, projects: ['B'] }) },
    ],
  },
  {
    store: 'runway',
    description: 'Runway rows',
    writes: [
      { workspaceId: 'ws-a', key: 'item:yt:A-1', value: null },
      { workspaceId: 'ws-a', key: 'item:yt:A-2', value: item('issue', 1) },
      { workspaceId: 'ws-a', key: 'item:sec:s1', value: item('section', 2, 'Later') },
      { workspaceId: 'ws-a', key: 'item:yt:A-3', value: item('issue', 3) },
      { workspaceId: 'ws-b', key: 'item:yt:B-1', value: item('issue', 1) },
    ],
  },
  {
    store: 'preferences',
    description: 'per-workspace sort',
    writes: [
      { workspaceId: 'ws-a', key: 'ws-a.sort', value: canonicalJson({ key: 'title' }) },
      { workspaceId: 'ws-b', key: 'ws-b.sort', value: canonicalJson({ key: 'rank' }) },
    ],
  },
];

function begin(p: Proc) {
  return p.coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a', 'ws-b'], change: { what: 'harness import' }, stagedInputSha256: 'a'.repeat(64), steps: PLAN });
}

/** Every store's data, by value. Duplicate rows would show as extra entries. */
function observe(dataDir: string, p: Proc): string {
  const state = p.store.requireJournal('observe').prepare('SELECT workspace_id, item_key, doc FROM test_workspace ORDER BY workspace_id, item_key').all();
  const runway = p.runway.prepare('SELECT workspace_id, item_id, kind, position, text FROM runway_item ORDER BY workspace_id, position, item_id').all();
  const prefsFile = join(dataDir, 'preferences.json');
  const prefs = existsSync(prefsFile) ? (JSON.parse(readFileSync(prefsFile, 'utf8')) as unknown) : null;
  return canonicalJson({ state, runway, prefs });
}

const runwayRowCount = (p: Proc) => (p.runway.prepare('SELECT count(*) AS n FROM runway_item').get() as { n: number }).n;
const locks = (p: Proc) => (p.store.requireJournal('locks').prepare('SELECT workspace_id FROM workspace_lock ORDER BY workspace_id').all() as { workspace_id: string }[]).map((r) => r.workspace_id);

let BEFORE = '';
let AFTER = '';

function newDataDir(): string {
  const d = tempDataDir();
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  seed(d);
  return d;
}

async function images(): Promise<void> {
  if (BEFORE) return;
  const d = newDataDir();
  const p = start(d);
  BEFORE = observe(d, p);
  const r = await (await begin(p)).run();
  expect(r.status).toBe('completed');
  AFTER = observe(d, p);
  expect(AFTER).not.toBe(BEFORE);
}

function which(data: string): 'before' | 'after' | 'neither' {
  return data === BEFORE ? 'before' : data === AFTER ? 'after' : 'neither';
}

/** Runs the operation until a kill; returns the operation ID. */
async function runUntilKilled(dataDir: string, faults: Parameters<typeof start>[1]): Promise<string> {
  const p = start(dataDir, faults);
  let operationId = '';
  try {
    const h = await begin(p);
    operationId = h.operationId;
    await h.run();
  } catch (err) {
    if (!(err instanceof Killed)) throw err;
  }
  if (!operationId) {
    operationId = (await p.journal.list()).map((o) => o.operationId).pop() ?? '';
  }
  return operationId;
}

// ─── Cases ──────────────────────────────────────────────────────────────────

const OPERATION_KILLS: { name: string; faults: Parameters<typeof start>[1]; settlesTo: string; data: string }[] = [
  { name: 'after the intent', faults: { journal: 'after-intent' }, settlesTo: 'failed', data: 'before' },
  { name: 'after the pre-operation backups', faults: { journal: 'after-pre-backup' }, settlesTo: 'applied-unverified', data: 'before' },
  ...[1, 2, 3].flatMap((stepNo) => [
    { name: `before step ${stepNo} applies`, faults: { coord: 'before-apply' as const, stepNo }, settlesTo: 'applied-unverified', data: stepNo === 1 ? 'before' : 'neither' },
    { name: `after step ${stepNo} applies, before its record`, faults: { coord: 'after-apply' as const, stepNo }, settlesTo: stepNo === 3 ? 'applied-unverified' : 'applied-unverified', data: stepNo === 3 ? 'after' : 'neither' },
  ]),
  { name: 'after the last outcome, before the final commit', faults: { journal: 'before-final' }, settlesTo: 'completed', data: 'after' },
  { name: 'after the final commit', faults: { journal: 'after-final-commit' }, settlesTo: 'completed', data: 'after' },
];

describe('coordinated operations: interrupted, then recovered by Kevin (harness)', () => {
  for (const k of OPERATION_KILLS) {
    it(`killed ${k.name}`, async () => {
      await images();
      // "after the pre-operation backups" has every step planned, but the
      // operation is pending with a backup: it is settled as not started.
      const expectedStatus = k.name === 'after the pre-operation backups' ? 'failed' : k.settlesTo;
      const d = newDataDir();
      const op = await runUntilKilled(d, k.faults);
      const p = await restart(d);
      const settled = (await p.journal.get(op))!.status;
      const data = which(observe(d, p));
      const recoverable = settled === 'applied-unverified';
      const inspection = recoverable ? await p.coord.inspect(op, 'a'.repeat(64)) : null;
      verdict(
        `killed ${k.name}: settled`,
        { settled: expectedStatus, data: k.data, completeOffered: recoverable, discardOffered: recoverable, locks: recoverable ? ['ws-a', 'ws-b'] : [] },
        { settled, data, completeOffered: inspection?.options.complete.offered ?? false, discardOffered: inspection?.options.discard.offered ?? false, locks: locks(p) },
        await p.journal.get(op),
      );
      if (!recoverable) return;

      for (const kind of ['complete', 'discard'] as const) {
        const d2 = newDataDir();
        const op2 = await runUntilKilled(d2, k.faults);
        const p2 = await restart(d2);
        const result = await p2.coord.recover(op2, kind, { stagedInputSha256: 'a'.repeat(64) });
        verdict(
          `killed ${k.name}: ${kind}`,
          { status: kind === 'complete' ? 'completed' : 'failed', data: kind === 'complete' ? 'after' : 'before', locks: [], noDuplicateRows: true },
          { status: result.status, data: which(observe(d2, p2)), locks: locks(p2), noDuplicateRows: runwayRowCount(p2) === (kind === 'complete' ? 5 : 4) },
          await p2.journal.get(op2),
        );
      }
    });
  }
});

const RECOVERY_KILLS: { point: CoordinatedFaultPoint; stepNo?: number }[] = [
  { point: 'recovery-recorded' },
  ...[1, 2, 3].flatMap((stepNo) => [
    { point: 'recovery-before-apply' as const, stepNo },
    { point: 'recovery-after-apply' as const, stepNo },
  ]),
  { point: 'recovery-before-final' },
];

describe('recovery actions interrupted, then continued or switched (harness)', () => {
  for (const first of ['complete', 'discard'] as const) {
    for (const then of ['complete', 'discard'] as const) {
      for (const kill of RECOVERY_KILLS) {
        const label = `${first} killed at ${kill.point}${kill.stepNo ? ` step ${kill.stepNo}` : ''}, then ${then}`;
        it(label, async () => {
          await images();
          const d = newDataDir();
          // Interrupted with steps 1 and 2 applied and step 3 not.
          const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
          const p = await restart(d, { coord: kill.point, stepNo: kill.stepNo });
          let killed = false;
          try {
            await p.coord.recover(op, first, { stagedInputSha256: 'a'.repeat(64) });
          } catch (err) {
            if (!(err instanceof Killed)) throw err;
            killed = true;
          }
          const p2 = await restart(d);
          const inspection = await p2.coord.inspect(op, 'a'.repeat(64));
          const result = await p2.coord.recover(op, then, { stagedInputSha256: 'a'.repeat(64) });
          const actions = p2.store
            .requireJournal('actions')
            .prepare('SELECT kind, status FROM recovery_action WHERE operation_id = ? ORDER BY created_at, rowid')
            .all(op) as { kind: string; status: string }[];
          verdict(
            label,
            {
              killed: true,
              unfinishedAction: first,
              status: then === 'complete' ? 'completed' : 'failed',
              data: then === 'complete' ? 'after' : 'before',
              locks: [],
              noDuplicateRows: true,
              actions: first === then ? [`${first}:completed`] : [`${first}:superseded`, `${then}:completed`],
            },
            {
              killed,
              unfinishedAction: inspection.unfinishedAction?.kind,
              status: result.status,
              data: which(observe(d, p2)),
              locks: locks(p2),
              noDuplicateRows: runwayRowCount(p2) === (then === 'complete' ? 5 : 4),
              actions: actions.map((a) => `${a.kind}:${a.status}`),
            },
            await p2.journal.get(op),
          );
        });
      }
    }
  }
});

describe('what is never offered or overwritten (harness)', () => {
  it('a change made by something else is a conflict: neither action runs, Leave unresolved keeps the locks', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
    const p = await restart(d);
    // Something outside the operation edits an affected Runway row.
    p.runway.prepare("UPDATE runway_item SET text = 'edited elsewhere' WHERE workspace_id = 'ws-a' AND item_id = 'sec:s1'").run();
    const edited = observe(d, p);
    const inspection = await p.coord.inspect(op, 'a'.repeat(64));
    const refused: string[] = [];
    for (const kind of ['complete', 'discard'] as const) {
      try {
        await p.coord.recover(op, kind, { stagedInputSha256: 'a'.repeat(64) });
      } catch (err) {
        if (err instanceof RecoveryRefusedError) refused.push(kind);
        else throw err;
      }
    }
    await p.coord.leaveUnresolved(op, 'harness: conflict left for Kevin');
    const finding = p.store.requireJournal('finding').prepare("SELECT check_id FROM finding WHERE subject = ?").get(op) as { check_id: string } | undefined;
    verdict(
      'conflict',
      { conflicts: 1, offered: [false, false, true], refused: ['complete', 'discard'], unchanged: true, status: 'unresolved', locks: ['ws-a', 'ws-b'], finding: 'coordinated-operation' },
      {
        conflicts: inspection.conflicts.length,
        offered: [inspection.options.complete.offered, inspection.options.discard.offered, inspection.options.leaveUnresolved.offered],
        refused,
        unchanged: observe(d, p) === edited,
        status: (await p.journal.get(op))!.status,
        locks: locks(p),
        finding: finding?.check_id,
      },
    );
  });

  it('damaged images: only Leave unresolved is offered, and nothing is restored', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
    const p = await restart(d);
    p.store.requireJournal('tamper').prepare("UPDATE operation_image SET before_value = '\"forged\"' WHERE operation_id = ? AND item_key = 'doc' AND workspace_id = 'ws-a'").run(op);
    const before = observe(d, p);
    const inspection = await p.coord.inspect(op, 'a'.repeat(64));
    let refused = false;
    try {
      await p.coord.recover(op, 'discard');
    } catch (err) {
      refused = err instanceof RecoveryRefusedError;
    }
    verdict(
      'damaged images',
      { offered: [false, false, true], refused: true, unchanged: true, locks: ['ws-a', 'ws-b'] },
      { offered: [inspection.options.complete.offered, inspection.options.discard.offered, inspection.options.leaveUnresolved.offered], refused, unchanged: observe(d, p) === before, locks: locks(p) },
    );
  });

  it('a staged input that changed: Complete is not offered, Discard is', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 1 });
    const p = await restart(d);
    const inspection = await p.coord.inspect(op, 'b'.repeat(64));
    const result = await p.coord.recover(op, 'discard');
    verdict(
      'staged input changed',
      { complete: false, discard: true, status: 'failed', data: 'before' },
      { complete: inspection.options.complete.offered, discard: inspection.options.discard.offered, status: result.status, data: which(observe(d, p)) },
    );
  });

  it('a Runway backup that cannot be written: nothing starts, no store changes, locks released', async () => {
    await images();
    const d = newDataDir();
    const base = start(d);
    const before = observe(d, base);
    const p = start(d, {}, {
      runway: {
        ...runwayParticipant(() => base.runway, join(d, RUNWAY_BACKUP_DIRNAME)),
        backup: () => Promise.reject(new Error('disk full')),
      },
    });
    let code = '';
    try {
      await begin(p);
    } catch (err) {
      if (err instanceof JournalRefusedError) code = err.code;
      else throw err;
    }
    const ops = await p.journal.list();
    verdict(
      'Runway backup fails',
      { code: 'backup-failed', status: 'failed', allPlanned: true, unchanged: true, locks: [] },
      { code, status: ops[0]?.status, allPlanned: ops[0]?.steps.every((s) => s.status === 'planned'), unchanged: observe(d, p) === before, locks: locks(p) },
    );
  });

  it('a second operation on a locked workspace is refused before anything is written', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 1 });
    const p = await restart(d);
    let code = '';
    try {
      await p.coord.begin({ kind: 'local.workspace-delete', workspaceIds: ['ws-b'], change: null, steps: [{ store: 'state', description: 'remove', writes: [{ workspaceId: 'ws-b', key: 'doc', value: null }] }] });
    } catch (err) {
      if (err instanceof JournalRefusedError) code = err.code;
      else throw err;
    }
    const lockState = p.store.lockState('ws-b');
    verdict('locked workspace', { code: 'lock-held', lockState: 'locked', heldBy: op }, { code, lockState: lockState.state, heldBy: lockState.state === 'locked' ? lockState.operationId : null });
  });
});
