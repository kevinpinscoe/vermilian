// The operation journal (VERM-176): the protocol's unit behaviour. The
// fault-injection recovery harness against the fake tracker is
// operationJournal.harness.test.ts.

import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOUNDARY_INTERVAL_MS,
  BOUNDARY_INTERVAL_STEPS,
  JournalRefusedError,
  OperationJournal,
  assertNoCredential,
  nothingSent,
  type JournalProgress,
} from './operationJournal';
import { operationKind, operationKinds, registerOperationKind, TRACKER_OPERATION_KINDS } from './operationKinds';
import { listPublishedBackups } from './stateBackup';
import { INSTALLATION_FILENAME, OPERATION_STATUSES, STATE_DB_FILENAME, readOperation, rowChecksum, statePaths, verifyJournalChecksums } from './stateDb';
import { StateStore } from './stateStore';
import { seedOperation, tamperLock, tamperOperation, tempDataDir } from './stateTestFixtures';
import type { PublicationStep } from './stateBackup';

registerOperationKind({ kind: 'test.set', owner: 'config', idempotent: true, recognition: 'observable', recognizedBy: 'the value read back' });
registerOperationKind({ kind: 'test.append', owner: 'membership', idempotent: false, recognition: 'marker', recognizedBy: 'the marker' });
registerOperationKind({ kind: 'test.blind', owner: 'repair', idempotent: false, recognition: 'unobservable', recognizedBy: 'it cannot be' });

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Clock {
  now: () => Date;
  advance: (ms: number) => void;
}
function clock(start = Date.parse('2026-12-12T10:00:00.000Z')): Clock {
  let t = start;
  return { now: () => new Date(t), advance: (ms) => (t += ms) };
}

function setup(opts: { failBackup?: { on: boolean; step: PublicationStep }; clock?: Clock; dataDir?: string } = {}) {
  const dataDir = opts.dataDir ?? tempDataDir();
  if (!opts.dataDir) dirs.push(dataDir);
  const c = opts.clock ?? clock();
  const fault = opts.failBackup;
  const store = new StateStore({
    dataDir,
    now: c.now,
    backupFaults: fault
      ? {
          [fault.step]: () => {
            if (fault.on) throw new Error(`${fault.step} failed (test)`);
          },
        }
      : undefined,
  });
  stores.push(store);
  expect(store.open().state).toBe('ready');
  return { dataDir, store, journal: new OperationJournal(store), clock: c };
}

function db(store: StateStore): DatabaseSync {
  return store.requireJournal('test');
}

const base = { trackerContext: 'youtrack:https://tracker.example', baseState: { value: 'old' }, change: { value: 'new' } };

describe('operation kinds', () => {
  it('records idempotence and recognition for every tracker-write kind', () => {
    for (const k of TRACKER_OPERATION_KINDS) {
      expect(typeof k.idempotent).toBe('boolean');
      expect(['observable', 'marker', 'unobservable']).toContain(k.recognition);
      expect(k.recognizedBy.length).toBeGreaterThan(10);
    }
    expect(operationKind('tracker.issue-create')?.idempotent).toBe(false);
    expect(operationKind('tracker.comment-append')?.idempotent).toBe(false);
    expect(operationKind('tracker.worklog-add')?.idempotent).toBe(false);
    expect(operationKind('tracker.field-set')?.idempotent).toBe(true);
    expect(operationKinds().map((k) => k.kind)).toContain('test.set');
  });

  it('refuses a kind registered again with different facts, or with no recognition rule', () => {
    expect(() => registerOperationKind({ kind: 'test.set', owner: 'config', idempotent: false, recognition: 'observable', recognizedBy: 'x' })).toThrow(/already registered/);
    expect(() => registerOperationKind({ kind: 'test.other', owner: 'config', idempotent: true, recognition: 'observable', recognizedBy: ' ' })).toThrow(/recognized/);
    expect(() => registerOperationKind({ kind: 'Bad Kind', owner: 'config', idempotent: true, recognition: 'observable', recognizedBy: 'x' })).toThrow(/Invalid/);
  });
});

describe('redaction', () => {
  it('refuses credentials by key and by value, and allows credential references', () => {
    expect(() => assertNoCredential({ token: 'abc' })).toThrow(JournalRefusedError);
    expect(() => assertNoCredential({ nested: [{ Authorization: 'x' }] })).toThrow(/credential/);
    expect(() => assertNoCredential({ note: 'perm:YWRtaW4=.NDQtMA==.abcdefghij' })).toThrow(/credential/);
    expect(() => assertNoCredential(['Bearer abcdefghijklmnop'])).toThrow(/credential/);
    expect(() => assertNoCredential({ k: '-----BEGIN OPENSSH PRIVATE KEY-----' })).toThrow(/credential/);
    expect(() => assertNoCredential({ credentialRef: 'youtrack-main', tokenRef: 'op://x', hasToken: true, tokenCount: 2, summary: 'a token was rotated' })).not.toThrow();
  });

  it('writes nothing when an intent carries a credential', async () => {
    const { store, journal, dataDir } = setup();
    await expect(journal.begin({ ...base, kind: 'test.set', change: { password: 'hunter2' }, steps: ['set'] })).rejects.toMatchObject({ code: 'credential' });
    expect(db(store).prepare('SELECT count(*) AS n FROM operation').get()).toEqual({ n: 0 });
    expect(listPublishedBackups(statePaths(dataDir).backups)).toHaveLength(0);
  });
});

describe('begin', () => {
  it('commits the full intent, base state, steps and locks, then a verified boundary backup holding them', async () => {
    const { store, journal, dataDir } = setup();
    const progress: JournalProgress[] = [];
    const h = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a', 'ws-b'], steps: ['one', 'two'], onProgress: (p) => progress.push(p) });
    const op = await journal.get(h.operationId);
    expect(op).toMatchObject({
      status: 'pending',
      kind: 'test.set',
      owner: 'config',
      workspaceId: 'ws-a',
      baseState: { value: 'old' },
      intent: { version: 1, kind: 'test.set', idempotent: true, recognition: 'observable', workspaces: ['ws-a', 'ws-b'], change: { value: 'new' }, steps: ['one', 'two'] },
    });
    expect(op?.steps.map((s) => s.status)).toEqual(['planned', 'planned']);
    expect(op?.events).toMatchObject([{ from: null, to: 'pending', note: 'intent recorded' }]);
    expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: h.operationId });
    expect(store.lockState('ws-b')).toMatchObject({ state: 'locked', operationId: h.operationId });
    expect(store.lockState('ws-c')).toEqual({ state: 'unlocked' });
    // The boundary backup holds the operation's rows exactly.
    const backups = listPublishedBackups(statePaths(dataDir).backups);
    expect(backups.map((b) => b.kind)).toEqual(['boundary']);
    const copy = new DatabaseSync(backups[0].path, { readOnly: true });
    try {
      expect(readOperation(copy, h.operationId)?.checksums).toEqual(readOperation(db(store), h.operationId)?.checksums);
    } finally {
      copy.close();
    }
    expect(progress.map((p) => [p.phase, p.reason])).toEqual([
      ['backup-started', 'pre-operation'],
      ['backup-finished', 'pre-operation'],
    ]);
  });

  it('gives every operation a unique ID', async () => {
    const { journal } = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add((await journal.begin({ ...base, kind: 'test.set', steps: ['s'] })).operationId);
    expect(ids.size).toBe(5);
  });

  it('refuses a workspace locked by an unfinished operation, writing nothing', async () => {
    const { store, journal } = setup();
    const first = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['s'] });
    const count = () => (db(store).prepare('SELECT count(*) AS n FROM operation').get() as { n: number }).n;
    const before = count();
    await expect(journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-b', 'ws-a'], steps: ['s'] })).rejects.toMatchObject({ code: 'lock-held', operationId: first.operationId });
    expect(count()).toBe(before);
    expect(store.lockState('ws-b')).toEqual({ state: 'unlocked' });
  });

  it('does not start when the pre-operation boundary backup fails: recorded not started, locks released, nothing sent', async () => {
    const fault = { on: true, step: 'rename' as PublicationStep };
    const { store, journal } = setup({ failBackup: fault });
    let refused: JournalRefusedError | undefined;
    try {
      await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['s'] });
    } catch (e) {
      refused = e as JournalRefusedError;
    }
    expect(refused?.code).toBe('backup-failed');
    expect(refused?.message).toMatch(/did not start.*Nothing was sent to the tracker/);
    const op = await journal.get(refused?.operationId as string);
    expect(op?.status).toBe('failed');
    expect(op?.events.at(-1)?.note).toMatch(/^not started: the pre-operation boundary backup failed/);
    expect(op?.steps.map((s) => s.status)).toEqual(['planned']);
    expect(op?.nothingSent).toBe(true);
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
  });

  it('refuses an unknown kind or an operation without steps', async () => {
    const { journal } = setup();
    await expect(journal.begin({ ...base, kind: 'test.nope', steps: ['s'] })).rejects.toMatchObject({ code: 'unknown-kind' });
    await expect(journal.begin({ ...base, kind: 'test.set', steps: [] })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses to start while the journal cannot be trusted', async () => {
    const { store, journal, dataDir } = setup();
    seedOperation(db(store), { id: 'x', installationId: store.installationId as string });
    store.close();
    tamperOperation(join(dataDir, STATE_DB_FILENAME), 'x');
    store.open();
    await expect(journal.begin({ ...base, kind: 'test.set', steps: ['s'] })).rejects.toThrow(/cannot start: the state database is damaged/);
  });
});

describe('steps and finish', () => {
  it('records each step applying before the call and its outcome after; completed releases the locks', async () => {
    const { store, journal } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['one', 'two'] });
    let seenDuringCall: string[] = [];
    await h.runStep(1, async () => {
      seenDuringCall = (await journal.get(h.operationId))?.steps.map((s) => s.status) ?? [];
      return { id: 'R-1' };
    }, { summarize: (v) => v });
    expect(seenDuringCall).toEqual(['applying', 'planned']);
    await h.runStep(2, async () => 'ok');
    const result = await h.finish();
    expect(result.status).toBe('completed');
    const op = await journal.get(h.operationId);
    expect(op?.status).toBe('completed');
    expect(op?.steps).toMatchObject([{ status: 'succeeded', outcome: { id: 'R-1' } }, { status: 'succeeded' }]);
    expect(op?.events.map((e) => e.to)).toEqual(['pending', 'applying', 'completed']);
    expect(op?.events.every((e) => !Number.isNaN(Date.parse(e.at)))).toBe(true);
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
    expect(result.backups.map((b) => [b.reason, b.ok])).toEqual([
      ['pre-operation', true],
      ['final', true],
    ]);
    expect(verifyJournalChecksums(db(store))).toEqual([]);
  });

  it('records a 4xx answer as a rejection (failed) and a lost answer as uncertain (applied-unverified, lock kept)', async () => {
    const { store, journal } = setup();
    const a = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['one', 'two'] });
    await a.runStep(1, async () => 'ok');
    await expect(a.runStep(2, () => Promise.reject({ status: 400, message: 'Bad field' }))).rejects.toMatchObject({ status: 400 });
    expect((await a.finish()).status).toBe('failed');
    expect((await journal.get(a.operationId))?.steps.map((s) => s.status)).toEqual(['succeeded', 'rejected']);
    // failed from a recorded rejection: something was sent.
    expect((await journal.get(a.operationId))?.nothingSent).toBe(false);
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });

    const b = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['one'] });
    await expect(b.runStep(1, () => Promise.reject(new TypeError('fetch failed')))).rejects.toThrow('fetch failed');
    expect((await b.finish()).status).toBe('applied-unverified');
    expect((await journal.get(b.operationId))?.nothingSent).toBe(false);
    expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: b.operationId });
  });

  it('refuses to finish with steps never attempted, and abandons only before anything was sent', async () => {
    const { journal } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['one', 'two'] });
    await h.runStep(1, async () => 'ok');
    await expect(h.finish()).rejects.toThrow(/never attempted/);
    await expect(h.abandon('changed my mind')).rejects.toThrow(/cannot be abandoned/);
    const g = await journal.begin({ ...base, kind: 'test.set', steps: ['one'] });
    await g.abandon('cancelled before sending');
    expect((await journal.get(g.operationId))?.events.at(-1)?.note).toBe('not started: cancelled before sending; nothing was sent');
    expect((await journal.get(g.operationId))?.nothingSent).toBe(true);
    expect((await journal.get(h.operationId))?.nothingSent).toBe(false);
  });

  it('never records a credential in a step outcome', async () => {
    const { journal } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['one'] });
    await expect(h.runStep(1, async () => ({ token: 'secret-value' }), { summarize: (v) => v })).rejects.toMatchObject({ code: 'credential' });
  });

  it(`takes a boundary backup every ${BOUNDARY_INTERVAL_STEPS} steps and every ${BOUNDARY_INTERVAL_MS / 1000} s, whichever comes first`, async () => {
    const c = clock();
    const { journal } = setup({ clock: c });
    const n = BOUNDARY_INTERVAL_STEPS * 2 + 3;
    const h = await journal.begin({ ...base, kind: 'test.set', steps: Array.from({ length: n }, (_, i) => `step ${i + 1}`) });
    for (let i = 1; i <= n; i++) await h.runStep(i, async () => 'ok');
    let result = await h.finish();
    expect(result.backups.map((b) => b.reason)).toEqual(['pre-operation', 'interval', 'interval', 'final']);

    const t = await journal.begin({ ...base, kind: 'test.set', steps: ['a', 'b', 'c'] });
    await t.runStep(1, async () => 'ok');
    c.advance(BOUNDARY_INTERVAL_MS);
    await t.runStep(2, async () => 'ok');
    await t.runStep(3, async () => 'ok');
    result = await t.finish();
    expect(result.backups.map((b) => b.reason)).toEqual(['pre-operation', 'interval', 'final']);
  });

  it('keeps the outcome committed when the final boundary backup fails, and reports it', async () => {
    const fault = { on: false, step: 'fsync' as PublicationStep };
    const { store, journal } = setup({ failBackup: fault });
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['one'] });
    await h.runStep(1, async () => 'ok');
    fault.on = true;
    const result = await h.finish();
    expect(result.status).toBe('completed');
    expect(result.finalBackupError).toMatch(/fsync failed/);
    expect((await journal.get(h.operationId))?.status).toBe('completed');
    const status = store.status();
    expect(status.state === 'ready' && status.lastFailure).toMatch(/boundary backup/);
  });

  it('continues after a failed interval backup: the intent is already protected', async () => {
    const fault = { on: false, step: 'integrity' as PublicationStep };
    const { journal } = setup({ failBackup: fault });
    const h = await journal.begin({ ...base, kind: 'test.set', steps: Array.from({ length: BOUNDARY_INTERVAL_STEPS + 1 }, (_, i) => `s${i}`) });
    fault.on = true;
    for (let i = 1; i <= BOUNDARY_INTERVAL_STEPS + 1; i++) await h.runStep(i, async () => 'ok');
    fault.on = false;
    const result = await h.finish();
    expect(result.status).toBe('completed');
    expect(result.backups.map((b) => [b.reason, b.ok])).toEqual([
      ['pre-operation', true],
      ['interval', false],
      ['final', true],
    ]);
  });
});

describe('settleInterrupted', () => {
  it('lists interrupted operations and decides only what the records establish', async () => {
    const { store, journal } = setup();
    const id = store.installationId as string;
    const d = db(store);
    // Not started: every step planned.
    seedOperation(d, { id: 'p', installationId: id, status: 'pending', workspaceId: 'ws-p', lock: true });
    // Every step recorded succeeded, then interrupted before finish().
    seedOperation(d, { id: 'done', installationId: id, status: 'applying', steps: 1 });
    d.prepare(`UPDATE operation_step SET status = 'succeeded' WHERE operation_id = 'done'`).run();
    // A step left applying: its answer was never recorded.
    seedOperation(d, { id: 'mid', installationId: id, status: 'applying', workspaceId: 'ws-m', lock: true, steps: 2 });
    d.prepare(`UPDATE operation_step SET status = 'applying' WHERE operation_id = 'mid' AND step_no = 1`).run();
    for (const op of ['done', 'mid']) rechecksum(d, op);
    const report = await journal.settleInterrupted();
    expect(report.interrupted.map((o) => o.operationId).sort()).toEqual(['done', 'mid', 'p']);
    expect(Object.fromEntries(report.settled.map((s) => [s.operationId, s.to]))).toEqual({ p: 'failed', done: 'completed', mid: 'applied-unverified' });
    expect(report.needsReconciliation).toEqual(['mid']);
    expect(Object.fromEntries(await Promise.all(['p', 'done', 'mid'].map(async (id) => [id, (await journal.get(id))?.nothingSent])))).toEqual({ p: true, done: false, mid: false });
    expect((await journal.get('mid'))?.steps.map((s) => s.status)).toEqual(['uncertain', 'planned']);
    expect(store.lockState('ws-p')).toEqual({ state: 'unlocked' });
    expect(store.lockState('ws-m')).toMatchObject({ state: 'locked', operationId: 'mid' });
    expect(verifyJournalChecksums(d)).toEqual([]);
  });
});

describe('reconcile', () => {
  async function uncertain(journal: OperationJournal, kind = 'test.set') {
    const h = await journal.begin({ ...base, kind, workspaceIds: ['ws-r'], steps: ['one'] });
    await expect(h.runStep(1, () => Promise.reject({ status: 503, message: 'down' }))).rejects.toBeTruthy();
    await h.finish();
    return h.operationId;
  }

  it.each([
    ['intended', 'state-verified', null],
    ['original', 'unresolved', 'original-state'],
    ['neither', 'unresolved', 'conflict'],
    ['unavailable', 'unresolved', 'unavailable'],
    ['unobservable', 'unresolved', 'unobservable'],
  ] as const)('classifies an observation of %s as %s (%s), never completed or failed', async (state, status, reason) => {
    const { journal, store } = setup();
    const id = await uncertain(journal);
    const r = await journal.reconcile(id, async () => ({ state }));
    expect(r).toMatchObject({ status, reason });
    const op = await journal.get(id);
    expect(op?.status).toBe(status);
    expect(op?.unresolvedReason).toBe(reason);
    expect(op?.events.at(-1)?.note).toMatch(/^reconciled: /);
    expect(store.lockState('ws-r').state).toBe(status === 'state-verified' ? 'unlocked' : 'locked');
  });

  it('classifies an observer failure as unavailable, and an unobservable kind without asking', async () => {
    const { journal } = setup();
    const a = await uncertain(journal);
    expect(await journal.reconcile(a, () => Promise.reject(new Error('tracker down')))).toMatchObject({ status: 'unresolved', reason: 'unavailable', detail: 'tracker down' });
    // Re-checked later: unresolved can be reconciled again.
    expect(await journal.reconcile(a, async () => ({ state: 'intended' }))).toMatchObject({ status: 'state-verified' });
    const b = await uncertain(journal, 'test.blind');
    let asked = false;
    expect(
      await journal.reconcile(b, async () => {
        asked = true;
        return { state: 'intended' };
      }),
    ).toMatchObject({ status: 'unresolved', reason: 'unobservable' });
    expect(asked).toBe(false);
  });

  it('refuses a final operation and another installation’s', async () => {
    const { journal, store } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['one'] });
    await h.runStep(1, async () => 'ok');
    await h.finish();
    await expect(journal.reconcile(h.operationId, async () => ({ state: 'intended' }))).rejects.toMatchObject({ code: 'not-reconcilable' });
    seedOperation(db(store), { id: 'foreign', installationId: '00000000-0000-4000-8000-000000000000', status: 'applied-unverified' });
    await expect(journal.reconcile('foreign', async () => ({ state: 'intended' }))).rejects.toThrow(/quarantined/);
  });
});

describe('repeats', () => {
  it('needs acknowledgement of duplication for a non-idempotent kind whose outcome is uncertain, and takes over its locks', async () => {
    const { journal, store } = setup();
    const h = await journal.begin({ ...base, kind: 'test.append', workspaceIds: ['ws-a'], steps: ['append'] });
    await expect(h.runStep(1, () => Promise.reject(new TypeError('fetch failed')))).rejects.toBeTruthy();
    await h.finish();
    await journal.reconcile(h.operationId, async () => ({ state: 'original' }));
    expect(await journal.repeatWarning(h.operationId)).toMatch(/not idempotent, so repeating it may duplicate its effect/);
    await expect(journal.begin({ ...base, kind: 'test.append', workspaceIds: ['ws-a'], steps: ['append'], repeatOf: { operationId: h.operationId } })).rejects.toMatchObject({ code: 'repeat-unconfirmed' });
    const r = await journal.begin({ ...base, kind: 'test.append', workspaceIds: ['ws-a'], steps: ['append'], repeatOf: { operationId: h.operationId, acknowledgeDuplicateRisk: true } });
    expect((await journal.get(r.operationId))?.intent?.repeatOf).toEqual({ operationId: h.operationId, duplicateRiskAcknowledged: true });
    expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: r.operationId });
    // The original is unchanged: still unresolved, for Kevin.
    const original = await journal.get(h.operationId);
    expect(original?.status).toBe('unresolved');
    expect(original?.events.at(-1)?.note).toMatch(/lock passed to repeat/);
  });

  it('needs no acknowledgement for an idempotent kind, and refuses a repeat of an operation in progress', async () => {
    const { journal } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['s'] });
    await expect(journal.begin({ ...base, kind: 'test.set', steps: ['s'], repeatOf: { operationId: h.operationId } })).rejects.toMatchObject({ code: 'repeat-refused' });
    await expect(h.runStep(1, () => Promise.reject(new TypeError('lost')))).rejects.toBeTruthy();
    await h.finish();
    expect(await journal.repeatWarning(h.operationId)).toBeNull();
    await expect(journal.begin({ ...base, kind: 'test.set', steps: ['s'], repeatOf: { operationId: h.operationId } })).resolves.toBeTruthy();
  });
});

describe('lock and unfinished-operation state (fail closed)', () => {
  it('reports unknown, never unlocked, for a damaged journal with and without an unfinished operation, and an unreadable lock table', async () => {
    // Damaged journal, with an unfinished operation holding ws-a.
    {
      const { store, dataDir } = setup();
      seedOperation(db(store), { id: 'open', installationId: store.installationId as string, status: 'applying', workspaceId: 'ws-a', lock: true });
      seedOperation(db(store), { id: 'bad', installationId: store.installationId as string, status: 'completed' });
      store.close();
      tamperOperation(join(dataDir, STATE_DB_FILENAME), 'bad');
      store.open();
      expect(store.status().state).toBe('damaged');
      expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: 'open' });
      // The damaged record has no workspace, so other workspaces are known unlocked from the intact lock table.
      expect(store.lockState('ws-b')).toEqual({ state: 'unlocked' });
      expect(store.unfinishedState()).toMatchObject({ state: 'unknown' });
    }
    // Damaged journal, the damaged record being the unfinished operation itself.
    {
      const { store, dataDir } = setup();
      seedOperation(db(store), { id: 'open', installationId: store.installationId as string, status: 'applying', workspaceId: 'ws-a', lock: false });
      store.close();
      tamperOperation(join(dataDir, STATE_DB_FILENAME), 'open');
      store.open();
      expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: 'open' });
      expect(store.unfinishedState().state).toBe('unknown');
    }
    // A damaged lock row: every workspace unknown.
    {
      const { store, dataDir } = setup();
      seedOperation(db(store), { id: 'open', installationId: store.installationId as string, status: 'applying', workspaceId: 'ws-a', lock: true });
      store.close();
      tamperLock(join(dataDir, STATE_DB_FILENAME), 'ws-a');
      store.open();
      expect(store.lockState('ws-z')).toMatchObject({ state: 'unknown' });
      expect(store.runwayEdit('ws-z').ok).toBe(false);
    }
    // An unreadable lock table.
    {
      const { store } = setup();
      db(store).exec('DROP TABLE workspace_lock');
      expect(store.lockState('ws-a')).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/cannot be read/) });
    }
    // A database that cannot be read at all.
    {
      const { store, dataDir } = setup();
      store.close();
      writeFileSync(join(dataDir, STATE_DB_FILENAME), 'not a database at all, and long enough to be a file');
      store.open();
      expect(store.lockState('ws-a').state).toBe('unknown');
      expect(store.unfinishedState().state).toBe('unknown');
    }
  });

  it('lists unfinished operations when the journal is intact', async () => {
    const { store, journal } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', workspaceIds: ['ws-a'], steps: ['s'] });
    expect(store.unfinishedState()).toEqual({
      state: 'known',
      operations: [{ operationId: h.operationId, kind: 'test.set', owner: 'config', workspaceId: 'ws-a', status: 'pending' }],
    });
  });
});

describe('another installation', () => {
  it('quarantines every non-final operation of a database from another installation: shown, never replayed', async () => {
    const { store, journal, dataDir } = setup();
    const h = await journal.begin({ ...base, kind: 'test.set', steps: ['s'] });
    store.close();
    const other = tempDataDir();
    dirs.push(other);
    copyFileSync(join(dataDir, STATE_DB_FILENAME), join(other, STATE_DB_FILENAME));
    writeFileSync(join(other, 'vermilian-state-initialized.json'), '{}\n');
    const there = setup({ dataDir: other });
    expect(there.store.status()).toMatchObject({ state: 'ready', foreignInstallation: { quarantined: [h.operationId] } });
    expect((await there.journal.get(h.operationId))?.status).toBe('quarantined');
    const settled = await there.journal.settleInterrupted();
    expect(settled.settled).toEqual([]);
    await expect(there.journal.reconcile(h.operationId, async () => ({ state: 'intended' }))).rejects.toMatchObject({ code: 'not-reconcilable' });
    expect(readFileSync(join(other, INSTALLATION_FILENAME), 'utf8')).not.toContain(store.installationId as string);
  });
});

describe('nothingSent', () => {
  it('is true only for a failed operation none of whose steps was started', () => {
    expect(nothingSent('failed', ['planned', 'planned'])).toBe(true);
    expect(nothingSent('failed', ['succeeded', 'rejected'])).toBe(false);
    expect(nothingSent('failed', ['rejected', 'planned'])).toBe(false);
    expect(nothingSent('failed', [])).toBe(false);
    // A restored pending operation keeps planned steps but may have sent since its backup.
    for (const status of OPERATION_STATUSES.filter((x) => x !== 'failed')) expect(nothingSent(status, ['planned'])).toBe(false);
  });
});

it('covers every operation status the ADR names', () => {
  expect([...OPERATION_STATUSES].sort()).toEqual(
    ['applied-unverified', 'applying', 'completed', 'failed', 'pending', 'quarantined', 'state-verified', 'unresolved'].sort(),
  );
});

/** Re-checksums an operation's step rows after a test changed them with plain SQL. */
function rechecksum(d: DatabaseSync, operationId: string): void {
  const rows = d.prepare('SELECT * FROM operation_step WHERE operation_id = ?').all(operationId) as Record<string, unknown>[];
  for (const row of rows) {
    d.prepare('UPDATE operation_step SET checksum = ? WHERE operation_id = ? AND step_no = ?').run(rowChecksum('operation_step', row), operationId, Number(row.step_no));
  }
}
