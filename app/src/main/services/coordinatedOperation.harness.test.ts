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
  CoordinatedStepError,
  type Participants,
  type StateParticipant,
  valueSha256,
} from './coordinatedOperation';
import { JournalRefusedError, OperationJournal, type JournalFaultPoint } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { rowChecksum } from './stateDb';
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
  const coord = new CoordinatedOperations(journal, store, participants, { writeGateEnforced: true, ...(faults.coord ? { faults: { [faults.coord]: (c: { stepNo?: number }) => kill(faults.coord!, c.stepNo) } } : {}) });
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

// ─── VERM-244 corrections (Kevin, 2026-12-14): A–D ──────────────────────────

const SHA = 'a'.repeat(64);
const actionRows = (p: Proc, op: string) =>
  (p.store.requireJournal('actions').prepare('SELECT action_id, kind, status FROM recovery_action WHERE operation_id = ? ORDER BY created_at, rowid').all(op) as { action_id: string; kind: string; status: string }[]);
const statusOf = async (p: Proc, op: string) => (await p.journal.get(op))!.status;
const findings = (p: Proc, op: string) => (p.store.requireJournal('f').prepare('SELECT count(*) AS n FROM finding WHERE subject = ?').get(op) as { n: number }).n;

/** An operation interrupted with steps 1 and 2 applied, and a fresh process for its recovery. */
async function interrupted(faults: Parameters<typeof start>[1] = {}): Promise<{ d: string; op: string; p: Proc }> {
  await images();
  const d = newDataDir();
  const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
  return { d, op, p: await restart(d, faults) };
}

describe('A. recovery actions are serialized and authoritative', () => {
  it('concurrent Complete and Discard: the first runs to the end, the second is refused, nothing interleaves', async () => {
    const { d, op, p } = await interrupted();
    const [c, x] = await Promise.allSettled([p.coord.recover(op, 'complete', { stagedInputSha256: SHA }), p.coord.recover(op, 'discard')]);
    verdict(
      'A: concurrent Complete and Discard',
      { complete: 'fulfilled', discard: 'rejected', discardRefused: true, status: 'completed', data: 'after', actions: ['complete:completed'], locks: [] },
      {
        complete: c.status,
        discard: x.status,
        discardRefused: x.status === 'rejected' && x.reason instanceof RecoveryRefusedError,
        status: await statusOf(p, op),
        data: which(observe(d, p)),
        actions: actionRows(p, op).map((a) => `${a.kind}:${a.status}`),
        locks: locks(p),
      },
    );
  });

  it('a concurrent Leave unresolved waits for the running Discard and is then refused', async () => {
    const { d, op, p } = await interrupted();
    const [x, l] = await Promise.allSettled([p.coord.recover(op, 'discard'), p.coord.leaveUnresolved(op, 'clicked during Discard')]);
    verdict(
      'A: concurrent Leave unresolved',
      { discard: 'fulfilled', leave: 'rejected', status: 'failed', data: 'before', findings: 0, locks: [] },
      { discard: x.status, leave: l.status, status: await statusOf(p, op), data: which(observe(d, p)), findings: findings(p, op), locks: locks(p) },
    );
  });

  it('a superseded action writes nothing more and never releases the locks', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
    const p = start(d);
    await p.journal.settleInterrupted();
    // Another process supersedes the action after its first step (as a switch would).
    let superseded = '';
    const coord = new CoordinatedOperations(p.journal, p.store, { state: docs, runway: runwayParticipant(() => p.runway, join(d, RUNWAY_BACKUP_DIRNAME)), preferences: jsonFilePreferenceParticipant(join(d, 'preferences.json')) }, {
      faults: {
        'recovery-after-apply': ({ actionId, stepNo }) => {
          if (stepNo !== 1 || superseded) return;
          const db = p.store.requireJournal('supersede');
          const row = db.prepare('SELECT * FROM recovery_action WHERE action_id = ?').get(actionId!) as Record<string, unknown>;
          const next = { ...row, status: 'superseded', note: 'superseded elsewhere' };
          db.prepare('UPDATE recovery_action SET status = ?, note = ?, checksum = ? WHERE action_id = ?').run('superseded', 'superseded elsewhere', rowChecksum('recovery_action', next), actionId!);
          superseded = actionId!;
        },
      },
    });
    let refused = '';
    try {
      await coord.recover(op, 'complete', { stagedInputSha256: SHA });
    } catch (err) {
      refused = err instanceof RecoveryRefusedError ? err.reasons.join() : String(err);
    }
    const laterMarkers = (p.runway.prepare('SELECT count(*) AS n FROM operation_step_marker WHERE action_id = ?').get(superseded) as { n: number }).n;
    verdict(
      'A: superseded action stops',
      { refused: 'superseded', status: 'applied-unverified', locks: ['ws-a', 'ws-b'], laterRunwayMarkers: 0 },
      { refused, status: await statusOf(p, op), locks: locks(p), laterRunwayMarkers: laterMarkers },
    );
  });
});

describe('B. actual data, not records, decides success', () => {
  it('a Runway marker whose rows no longer hold the target image does not count: locks kept', async () => {
    await images();
    const d = newDataDir();
    const op = await runUntilKilled(d, { coord: 'after-apply', stepNo: 2 });
    // Complete killed right after its Runway step applied (marker written).
    const p1 = await restart(d, { coord: 'recovery-after-apply', stepNo: 2 });
    await p1.coord.recover(op, 'complete', { stagedInputSha256: SHA }).catch((e: unknown) => {
      if (!(e instanceof Killed)) throw e;
    });
    const p = await restart(d);
    // The rows are put back to their before-image by something else: the marker now lies.
    p.runway.prepare("DELETE FROM runway_item WHERE workspace_id IN ('ws-a', 'ws-b')").run();
    const ins = p.runway.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES ('ws-a', ?, ?, ?, 0, ?, ?, ?)");
    ins.run('yt:A-1', 'issue', 1, null, AT, AT);
    ins.run('yt:A-2', 'issue', 2, null, AT, AT);
    ins.run('sec:s1', 'section', 3, 'Later', AT, AT);
    let reason = '';
    try {
      await p.coord.recover(op, 'complete', { stagedInputSha256: SHA });
    } catch (err) {
      reason = err instanceof RecoveryRefusedError ? err.reasons.join() : String(err);
    }
    verdict(
      'B: marker with mismatched data',
      { reason: 'evidence inconsistent', status: 'applied-unverified', locks: ['ws-a', 'ws-b'], running: 'complete:running' },
      { reason, status: await statusOf(p, op), locks: locks(p), running: actionRows(p, op).map((a) => `${a.kind}:${a.status}`).find((a) => a.endsWith('running')) },
    );
  });

  it('the final verification must pass before the locks are released', async () => {
    const { d, op } = await interrupted();
    const p = start(d, { coord: 'recovery-before-final' });
    await p.journal.settleInterrupted();
    // Instead of killing at the fault point, change a preference behind the action's back.
    const coord = new CoordinatedOperations(p.journal, p.store, { state: docs, runway: runwayParticipant(() => p.runway, join(d, RUNWAY_BACKUP_DIRNAME)), preferences: jsonFilePreferenceParticipant(join(d, 'preferences.json')) }, {
      faults: {
        'recovery-before-final': () => {
          const file = join(d, 'preferences.json');
          const prefs = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
          prefs['ws-a.sort'] = { key: 'rank' }; // back to the before-image after Complete wrote the after-image
          writeFileSync(file, JSON.stringify(prefs));
        },
      },
    });
    let reason = '';
    try {
      await coord.recover(op, 'complete', { stagedInputSha256: SHA });
    } catch (err) {
      reason = err instanceof RecoveryRefusedError ? err.reasons.join() : String(err);
    }
    verdict(
      'B: final verification before unlock',
      { reason: 'final verification failed', status: 'applied-unverified', locks: ['ws-a', 'ws-b'] },
      { reason, status: await statusOf(p, op), locks: locks(p) },
    );
  });
});

describe('C. an error after the write applied is not a rejection', () => {
  const plan2: CoordinatedStepPlan[] = [PLAN[2], PLAN[0]];
  it('a preference write that applies, then reports an error: uncertain (write observed), operation left for recovery, locks kept', async () => {
    await images();
    const d = newDataDir();
    const real = jsonFilePreferenceParticipant(join(d, 'preferences.json'));
    const p = start(d, {}, { preferences: { read: real.read, apply: async (items) => { await real.apply(items); throw new Error('fsync of the directory failed'); } } });
    const h = await p.coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a', 'ws-b'], change: null, steps: plan2 });
    let status = '';
    try {
      await h.run();
    } catch (err) {
      status = (err as { status?: string }).status ?? String(err);
    }
    const op = (await p.journal.get(h.operationId))!;
    verdict(
      'C: applied then error',
      { status: 'applied-unverified', steps: ['uncertain', 'planned'], locks: ['ws-a', 'ws-b'] },
      { status, steps: op.steps.map((s) => s.status), locks: locks(p) },
    );
  });

  it('a write whose outcome cannot be read back is uncertain, never rejected; locks kept, nothing retried', async () => {
    await images();
    const d = newDataDir();
    const real = jsonFilePreferenceParticipant(join(d, 'preferences.json'));
    let broken = false;
    const p = start(d, {}, {
      preferences: {
        read: (items) => {
          if (broken) throw new Error('file unreadable');
          return real.read(items);
        },
        apply: async (items) => {
          await real.apply(items);
          broken = true;
          throw new Error('device error');
        },
      },
    });
    const h = await p.coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a', 'ws-b'], change: null, steps: plan2 });
    await h.run().catch(() => undefined);
    const op = (await p.journal.get(h.operationId))!;
    verdict(
      'C: unreadable outcome',
      { status: 'applied-unverified', steps: ['uncertain', 'planned'], locks: ['ws-a', 'ws-b'] },
      { status: op.status, steps: op.steps.map((s) => s.status), locks: locks(p) },
    );
  });
});

describe('D. image completeness', () => {
  for (const tamper of ['missing', 'unexpected'] as const) {
    it(`a ${tamper} image record (every checksum valid) prevents recovery; locks kept`, async () => {
      const { d, op, p } = await interrupted();
      const db = p.store.requireJournal('tamper');
      if (tamper === 'missing') {
        db.prepare("DELETE FROM operation_image WHERE operation_id = ? AND item_key = 'item:yt:A-3'").run(op);
      } else {
        const row = { operation_id: op, step_no: 2, store: 'runway', workspace_id: 'ws-a', item_key: 'item:yt:A-9', before_value: null, before_sha256: valueSha256(null), after_value: null, after_sha256: valueSha256(null) };
        db.prepare('INSERT INTO operation_image (operation_id, step_no, store, workspace_id, item_key, before_value, before_sha256, after_value, after_sha256, checksum) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          row.operation_id, row.step_no, row.store, row.workspace_id, row.item_key, row.before_value, row.before_sha256, row.after_value, row.after_sha256, rowChecksum('operation_image', row),
        );
      }
      const before = observe(d, p);
      const inspection = await p.coord.inspect(op, SHA);
      const refused: string[] = [];
      for (const kind of ['complete', 'discard'] as const) {
        await p.coord.recover(op, kind, { stagedInputSha256: SHA }).catch((e: unknown) => {
          if (e instanceof RecoveryRefusedError) refused.push(kind);
        });
      }
      verdict(
        `D: ${tamper} image record`,
        { problem: true, offered: [false, false, true], refused: ['complete', 'discard'], unchanged: true, locks: ['ws-a', 'ws-b'] },
        {
          problem: inspection.imageProblems.some((x) => x.includes(tamper === 'missing' ? 'missing' : 'not in the manifest')),
          offered: [inspection.options.complete.offered, inspection.options.discard.offered, inspection.options.leaveUnresolved.offered],
          refused,
          unchanged: observe(d, p) === before,
          locks: locks(p),
        },
      );
    });
  }
});

// ─── VERM-244 final correction (Kevin, 2026-12-14): a visible write after an error never completes ───

describe('an error after the last step applied: never completed, locks kept, also after a restart', () => {
  /** A preference participant whose write lands and then reports an error. */
  const throwingAfterWrite = (d: string): Partial<Participants> => {
    const real = jsonFilePreferenceParticipant(join(d, 'preferences.json'));
    return { preferences: { read: real.read, apply: async (items) => { await real.apply(items); throw new Error('rename succeeded, directory fsync failed'); } } };
  };
  const cases: { name: string; plan: CoordinatedStepPlan[]; steps: string[] }[] = [
    { name: 'single-step operation', plan: [PLAN[2]], steps: ['uncertain'] },
    { name: 'multi-step operation, final step', plan: [PLAN[0], PLAN[2]], steps: ['succeeded', 'uncertain'] },
  ];
  for (const c of cases) {
    for (const killedBeforeFinish of [false, true]) {
      it(`${c.name}${killedBeforeFinish ? ', process killed before finishing' : ''}: applied-unverified before and after a restart`, async () => {
        await images();
        const d = newDataDir();
        const p = start(d, killedBeforeFinish ? { journal: 'before-final' } : {}, throwingAfterWrite(d));
        const h = await p.coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a', 'ws-b'], change: null, steps: c.plan });
        let reported: string;
        try {
          await h.run();
          reported = 'returned';
        } catch (err) {
          reported = err instanceof CoordinatedStepError ? err.status : String(err);
        }
        const outcome = ((await p.journal.get(h.operationId))!.steps.at(-1)!.outcome ?? {}) as { observedWrite?: boolean };
        const atRun = { status: (await p.journal.get(h.operationId))!.status, locks: locks(p) };
        const q = await restart(d);
        const after = (await q.journal.get(h.operationId))!;
        const offered = (await q.coord.inspect(h.operationId)).options;
        verdict(
          `final step error: ${c.name}${killedBeforeFinish ? ' (killed before finish)' : ''}`,
          {
            reported: killedBeforeFinish ? 'applying' : 'applied-unverified',
            observedWrite: true,
            atRun: { status: killedBeforeFinish ? 'applying' : 'applied-unverified', locks: ['ws-a', 'ws-b'] },
            afterRestart: { status: 'applied-unverified', steps: c.steps, locks: ['ws-a', 'ws-b'] },
            recoveryOffered: { complete: true, discard: true, leaveUnresolved: true },
          },
          {
            reported,
            observedWrite: outcome.observedWrite,
            atRun,
            afterRestart: { status: after.status, steps: after.steps.map((s) => s.status), locks: locks(q) },
            recoveryOffered: { complete: offered.complete.offered, discard: offered.discard.offered, leaveUnresolved: offered.leaveUnresolved.offered },
          },
        );
      });
    }
  }

  it('the normal path still completes and releases the locks', async () => {
    await images();
    const d = newDataDir();
    const p = start(d);
    const h = await p.coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a', 'ws-b'], change: null, steps: [PLAN[0], PLAN[2]] });
    const r = await h.run();
    verdict('final step normal', { status: 'completed', locks: [] }, { status: r.status, locks: locks(p) });
  });
});
