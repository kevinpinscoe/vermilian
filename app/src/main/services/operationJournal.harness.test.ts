// AI-151 harness for the operation journal (VERM-176): demonstrated
// end-to-end recovery against the fake tracker, with fault injection.
//
// Each case runs a real operation through the journal against the in-memory
// fake YouTrack (src/main/api/fakeYouTrack.ts) and stops it at a fault point,
// as a killed process would: the work ends there, and the store is abandoned
// without closing it (no checkpoint, no cleanup). A fresh store then opens the
// same data directory, as the next start would, and recovery runs:
// settleInterrupted(), and reconcile() with the owner's observation of the
// fake tracker. Every journal transition is committed (WAL, synchronous=FULL)
// before the next fault point, so what the new store reads is what a new
// process would read.
//
// Cases:
//   - killed before and after the pre-operation boundary backup;
//   - killed mid-steps (between two steps);
//   - killed before the request was sent, after the step was committed;
//   - killed after the remote call, before its outcome was committed;
//   - killed after every outcome, before and after the final commit;
//   - the live database damaged after remote submission, restored from the
//     boundary backup through the recovery dialog's code path, reconciled;
//   - regression: the remote change reverted by another actor before
//     reconciliation is unresolved (original-state), never failed, never
//     repeated, for idempotent and non-idempotent kinds (creation, append,
//     time logging);
//   - a database from another installation: quarantined, never replayed.
//
// Every case asserts its classification and that the fake tracker received
// no repeated write. A failing case writes its case, expected, observed and
// the journal's records to the evidence directory
// (VERMILIAN_JOURNAL_EVIDENCE_DIR, or a temporary directory it names) and
// fails the run (non-zero exit). With the variable set, a passing run writes
// its summary there too.

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as fake from '../api/fakeYouTrack';
import { JOURNAL_FAULT_POINTS, OperationJournal, type JournalFaultPoint, type JournalOperation, type Observation } from './operationJournal';
import { STATE_DB_FILENAME, STATE_INITIALIZED_FILENAME, statePaths } from './stateDb';
import { StateStore } from './stateStore';
import { damageHeader, damagePage, tempDataDir } from './stateTestFixtures';

const URL = 'https://tracker.example';
const TOKEN = 'harness-token';
const PROJECT = { id: '0-e1', shortName: 'TEST' };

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
const evidenceRoot = process.env.VERMILIAN_JOURNAL_EVIDENCE_DIR ?? join(tmpdir(), 'vermilian-journal-harness-evidence');
const evidenceDir = join(evidenceRoot, stamp);

function verdict(name: string, expected: Record<string, unknown>, observed: Record<string, unknown>, journal?: unknown): void {
  const passed = JSON.stringify(expected) === JSON.stringify(pick(observed, Object.keys(expected)));
  records.push({ case: name, passed, expected, observed, journal });
  if (!passed) {
    mkdirSync(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `${name.replace(/[^a-z0-9]+/gi, '-')}.json`);
    writeFileSync(file, `${JSON.stringify({ case: name, expected, observed, journal }, null, 2)}\n`);
    console.error(`[journal harness] FAILED ${name}; evidence: ${file}`);
  }
  expect(pick(observed, Object.keys(expected)), name).toEqual(expected);
}

function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

afterAll(() => {
  const failed = records.filter((r) => !r.passed);
  if (process.env.VERMILIAN_JOURNAL_EVIDENCE_DIR || failed.length > 0) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, 'summary.json'),
      `${JSON.stringify({ harness: 'VERM-176 operation journal', at: new Date().toISOString(), cases: records.length, failed: failed.length, results: records.map(({ journal: _j, ...r }) => r) }, null, 2)}\n`,
    );
    console.info(`[journal harness] ${records.length - failed.length}/${records.length} cases passed; evidence: ${evidenceDir}`);
  }
});

// ─── Stores, kills and restarts ─────────────────────────────────────────────

class Killed extends Error {
  constructor(readonly at: string) {
    super(`killed at ${at}`);
  }
}

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const c of cleanups.splice(0)) c();
});

function newStore(dataDir: string): StateStore {
  const store = new StateStore({ dataDir });
  cleanups.push(() => store.close());
  const status = store.open();
  if (status.state !== 'ready' && status.state !== 'damaged') throw new Error(`store ${status.state}: ${status.detail}`);
  return store;
}

function newDataDir(): string {
  const d = tempDataDir();
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

// ─── Operation kinds against the fake tracker ───────────────────────────────

interface Kind {
  kind: string;
  label: string;
  /** Prepares the target and returns the base state. */
  base(): Promise<{ target: string; base: Record<string, unknown> }>;
  change(target: string): Record<string, unknown>;
  steps: string[];
  /** Sends step n; the counted write. */
  send(op: string, target: string, step: number): Promise<unknown>;
  observe(op: JournalOperation): Promise<Observation>;
  /** Another actor reverts the effect. */
  revert(op: string, target: string): Promise<void>;
}

let issueSeq = 0;
async function newIssue(summary: string): Promise<string> {
  issueSeq += 1;
  return (await fake.createIssue(URL, TOKEN, { projectId: PROJECT.id, summary: `${summary} ${issueSeq}`, status: null, priority: null, category: null, dueDate: null, ticket: null, ticketLink: null, relatedLink: null, notes: null, repoUrl: null })).idReadable;
}

const marker = (op: string) => `[vermilian-op:${op}]`;

const KINDS: Kind[] = [
  {
    kind: 'tracker.field-set',
    label: 'field set (idempotent, two steps)',
    async base() {
      const target = await newIssue('field target');
      const i = await fake.getBoardIssue(URL, TOKEN, target);
      return { target, base: { summary: i.summary, notes: i.fields.notes ?? null } };
    },
    change: (target) => ({ summary: `${target} renamed`, notes: 'set by the operation' }),
    steps: ['set the summary', 'set the notes'],
    async send(_op, target, step) {
      const c = this.change(target);
      return step === 1 ? fake.patchIssue(URL, TOKEN, target, 'summary', c.summary as string) : fake.patchIssue(URL, TOKEN, target, 'notes', c.notes as string);
    },
    async observe(op) {
      const target = (op.intent?.change as { target: string }).target;
      const i = await fake.getBoardIssue(URL, TOKEN, target);
      const now = { summary: i.summary, notes: i.fields.notes ?? null };
      const intended = (op.intent?.change as { fields: Record<string, unknown> }).fields;
      const base = op.baseState as Record<string, unknown>;
      if (JSON.stringify(now) === JSON.stringify(intended)) return { state: 'intended' };
      if (JSON.stringify(now) === JSON.stringify(base)) return { state: 'original' };
      return { state: 'neither', detail: `seen ${JSON.stringify(now)}` };
    },
    async revert(op, target) {
      const o = await opBase(op);
      await fake.patchIssue(URL, TOKEN, target, 'summary', o.summary as string);
      await fake.patchIssue(URL, TOKEN, target, 'notes', o.notes as string | null);
    },
  },
  {
    kind: 'tracker.issue-create',
    label: 'issue creation (non-idempotent)',
    async base() {
      return { target: PROJECT.id, base: { issuesWithMarker: 0 } };
    },
    change: () => ({ create: 'one issue' }),
    steps: ['create the issue'],
    async send(op) {
      return fake.createIssue(URL, TOKEN, { projectId: PROJECT.id, summary: `created ${marker(op)}`, status: null, priority: null, category: null, dueDate: null, ticket: null, ticketLink: null, relatedLink: null, notes: null, repoUrl: null });
    },
    async observe(op) {
      const n = (await fake.getIssues(URL, TOKEN, PROJECT.shortName)).filter((i) => i.summary.includes(marker(op.operationId))).length;
      return n === 1 ? { state: 'intended' } : n === 0 ? { state: 'original' } : { state: 'neither', detail: `${n} issues carry the marker` };
    },
    async revert(op) {
      const created = (await fake.getIssues(URL, TOKEN, PROJECT.shortName)).filter((i) => i.summary.includes(marker(op)));
      for (const i of created) await fake.deleteIssue(URL, TOKEN, i.idReadable);
    },
  },
  {
    kind: 'tracker.comment-append',
    label: 'comment append (non-idempotent)',
    async base() {
      return { target: await newIssue('comment target'), base: { commentsWithMarker: 0 } };
    },
    change: () => ({ append: 'one comment' }),
    steps: ['append the comment'],
    async send(op, target) {
      return fake.postComment(URL, TOKEN, target, `membership change ${marker(op)}`);
    },
    async observe(op) {
      const n = fake.getPostedComments().filter((c) => c.text.includes(marker(op.operationId))).length;
      return n === 1 ? { state: 'intended' } : n === 0 ? { state: 'original' } : { state: 'neither', detail: `${n} comments carry the marker` };
    },
    async revert(op) {
      const list = fake.getPostedComments();
      for (let i = list.length - 1; i >= 0; i--) if (list[i].text.includes(marker(op))) list.splice(i, 1);
    },
  },
  {
    kind: 'tracker.worklog-add',
    label: 'time logging (non-idempotent)',
    async base() {
      const target = await newIssue('worklog target');
      return { target, base: { worklogs: fake.getPostedWorklogsForTests().filter((w) => w.issueId === target).length } };
    },
    change: () => ({ minutes: 25 }),
    steps: ['log 25 minutes'],
    async send(_op, target) {
      return fake.postWorklog(URL, TOKEN, target, 25, 'Development');
    },
    async observe(op) {
      const target = (op.intent?.change as { target: string }).target;
      const n = fake.getPostedWorklogsForTests().filter((w) => w.issueId === target).length;
      const base = (op.baseState as { worklogs: number }).worklogs;
      return n === base + 1 ? { state: 'intended' } : n === base ? { state: 'original' } : { state: 'neither', detail: `${n - base} worklogs since the base` };
    },
    async revert(_op, target) {
      const list = fake.getPostedWorklogsForTests();
      const i = list.findIndex((w) => w.issueId === target);
      if (i >= 0) list.splice(i, 1);
    },
  },
];

const bases = new Map<string, Record<string, unknown>>();
async function opBase(op: string): Promise<Record<string, unknown>> {
  return bases.get(op) ?? {};
}

// Writes the operation itself sent, per operation.
const sent = new Map<string, number>();

interface Run {
  dataDir: string;
  operationId: string | null;
  target: string;
  killedAt: string | null;
  writesBefore: number;
}

/**
 * Runs `k` once with a fault at `point` (for a step point, on step `onStep`).
 * Returns when the run finished or was killed.
 */
async function runOperation(k: Kind, dataDir: string, point: JournalFaultPoint | null, onStep = 1): Promise<Run> {
  const store = newStore(dataDir);
  let operationId: string | null = null;
  const kill = (at: JournalFaultPoint) => (ctx: { operationId: string; stepNo?: number }) => {
    operationId = ctx.operationId;
    if (at === point && (ctx.stepNo === undefined || ctx.stepNo === onStep)) throw new Killed(at);
  };
  const faults = Object.fromEntries(JOURNAL_FAULT_POINTS.map((p) => [p, kill(p)]));
  const journal = new OperationJournal(store, { faults });
  const { target, base } = await k.base();
  const writesBefore = fake.issueWritesForTests();
  const run: Run = { dataDir, operationId: null, target, killedAt: null, writesBefore };
  try {
    const h = await journal.begin({ kind: k.kind, workspaceIds: ['ws-h'], trackerContext: `youtrack:${URL}`, baseState: base, change: { target, fields: k.change(target), ...k.change(target) }, steps: k.steps });
    operationId = h.operationId;
    bases.set(h.operationId, base);
    for (let n = 1; n <= k.steps.length; n++) {
      await h.runStep(n, async () => {
        sent.set(h.operationId, (sent.get(h.operationId) ?? 0) + 1);
        return k.send(h.operationId, target, n);
      });
    }
    await h.finish();
  } catch (err) {
    if (!(err instanceof Killed)) throw err;
    run.killedAt = err.at;
  }
  run.operationId = operationId;
  // The process is gone: the store is abandoned as it stands, never closed here.
  return run;
}

/** The next start: settle, then reconcile with the owner's observation. */
async function recover(k: Kind, run: Run) {
  const store = newStore(run.dataDir);
  const journal = new OperationJournal(store);
  const writesAtRestart = fake.issueWritesForTests();
  const settle = await journal.settleInterrupted();
  let reconciled: string | null = null;
  const id = run.operationId as string;
  const before = await journal.get(id);
  if (before && (before.status === 'applied-unverified' || before.status === 'unresolved')) {
    const r = await journal.reconcile(id, (op) => k.observe(op));
    reconciled = r.reason ? `${r.status}:${r.reason}` : r.status;
  }
  const op = await journal.get(id);
  return {
    store,
    journal,
    op,
    settle,
    observed: {
      status: op?.unresolvedReason ? `${op.status}:${op.unresolvedReason}` : op?.status,
      settledTo: settle.settled.find((s) => s.operationId === id)?.to ?? null,
      reconciled,
      // Recovery itself never writes to the tracker.
      recoveryWrites: fake.issueWritesForTests() - writesAtRestart,
      // The operation's own sends: never more than one per step.
      sends: sent.get(id) ?? 0,
      lock: store.lockState('ws-h').state,
      // The machine-readable "nothing was sent" record.
      nothingSent: op?.nothingSent,
    },
  };
}

const fieldSet = KINDS[0];

describe('killed at each fault point (field set, two steps)', () => {
  const cases: { point: JournalFaultPoint; step?: number; expected: Record<string, unknown> }[] = [
    { point: 'after-intent', expected: { status: 'failed', settledTo: 'failed', reconciled: null, recoveryWrites: 0, sends: 0, lock: 'unlocked', nothingSent: true } },
    { point: 'after-pre-backup', expected: { status: 'failed', settledTo: 'failed', reconciled: null, recoveryWrites: 0, sends: 0, lock: 'unlocked', nothingSent: true } },
    // Between the steps: step 1 applied, step 2 never sent.
    { point: 'after-outcome', step: 1, expected: { status: 'unresolved:conflict', settledTo: 'applied-unverified', reconciled: 'unresolved:conflict', recoveryWrites: 0, sends: 1, lock: 'locked' } },
    // Step 1 committed applying, the request never sent.
    { point: 'before-remote', step: 1, expected: { status: 'unresolved:original-state', settledTo: 'applied-unverified', reconciled: 'unresolved:original-state', recoveryWrites: 0, sends: 0, lock: 'locked', nothingSent: false } },
    // The last request sent, its answer never committed.
    { point: 'after-remote', step: 2, expected: { status: 'state-verified', settledTo: 'applied-unverified', reconciled: 'state-verified', recoveryWrites: 0, sends: 2, lock: 'unlocked' } },
    // Every outcome recorded, killed before finish() committed.
    { point: 'before-final', expected: { status: 'completed', settledTo: 'completed', reconciled: null, recoveryWrites: 0, sends: 2, lock: 'unlocked' } },
    // Final status committed, killed before the final boundary backup.
    { point: 'after-final-commit', expected: { status: 'completed', settledTo: null, reconciled: null, recoveryWrites: 0, sends: 2, lock: 'unlocked' } },
  ];
  for (const c of cases) {
    it(`killed at ${c.point}${c.step ? ` (step ${c.step})` : ''}`, async () => {
      const run = await runOperation(fieldSet, newDataDir(), c.point, c.step);
      expect(run.killedAt).toBe(c.point);
      const r = await recover(fieldSet, run);
      verdict(`kill ${c.point}${c.step ? ` step ${c.step}` : ''}`, c.expected, r.observed, r.op);
    });
  }
});

describe('non-idempotent kinds, killed around the remote call', () => {
  for (const k of KINDS.slice(1)) {
    it(`${k.label}: killed after the call, before its outcome was committed → state-verified, never repeated`, async () => {
      const run = await runOperation(k, newDataDir(), 'after-remote', 1);
      const r = await recover(k, run);
      verdict(`${k.kind} kill after-remote`, { status: 'state-verified', reconciled: 'state-verified', recoveryWrites: 0, sends: 1 }, r.observed, r.op);
      // The tracker holds the effect exactly once.
      expect((await k.observe(r.op as JournalOperation)).state).toBe('intended');
    });
    it(`${k.label}: killed before the call → unresolved (original-state), never failed`, async () => {
      const run = await runOperation(k, newDataDir(), 'before-remote', 1);
      const r = await recover(k, run);
      verdict(`${k.kind} kill before-remote`, { status: 'unresolved:original-state', recoveryWrites: 0, sends: 0 }, r.observed, r.op);
    });
  }
});

/**
 * Completes the operation's remote steps, commits their outcomes in the live
 * database, then damages the live database before the final boundary backup:
 * the only good copy is the pre-operation boundary backup, which holds the
 * operation as `pending`.
 */
async function damagedAfterSubmission(k: Kind, damage: (path: string) => void) {
  const dataDir = newDataDir();
  const run = await runOperation(k, dataDir, 'before-final');
  expect(run.killedAt).toBe('before-final');
  damage(statePaths(dataDir).db);
  const store = newStore(dataDir);
  expect(store.status().state).toBe('damaged');
  const candidates = store.recovery.candidates();
  const boundary = candidates.find((c) => c.name.includes('-boundary-') && c.verification.ok);
  if (!boundary) throw new Error(`no verified boundary backup among ${candidates.map((c) => c.name).join(', ')}`);
  const preview = await store.recovery.preview(boundary.path);
  const restored = await store.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: preview.workspaces.map((w) => w.id) });
  return { run, restored, store };
}

describe('live database damaged after remote submission, restored from the boundary backup', () => {
  for (const k of KINDS) {
    it(`${k.label}: restored operation becomes applied-unverified and reconciles to state-verified, with no repeat`, async () => {
      const { run, restored } = await damagedAfterSubmission(k, (p) => damageHeader(p));
      expect(restored.markedAppliedUnverified).toEqual([run.operationId]);
      const r = await recover(k, run);
      verdict(`${k.kind} damaged then restored`, { status: 'state-verified', settledTo: null, reconciled: 'state-verified', recoveryWrites: 0, sends: k.steps.length, nothingSent: false }, r.observed, r.op);
    });
    it(`${k.label}: reverted by another actor before reconciliation → unresolved (original-state), never failed, no repeat`, async () => {
      const { run } = await damagedAfterSubmission(k, (p) => damagePage(p, 2));
      await k.revert(run.operationId as string, run.target);
      const r = await recover(k, run);
      verdict(`${k.kind} reverted by another actor`, { status: 'unresolved:original-state', reconciled: 'unresolved:original-state', recoveryWrites: 0, sends: k.steps.length, lock: 'locked', nothingSent: false }, r.observed, r.op);
      expect(r.op?.events.map((e) => e.to)).not.toContain('failed');
    });
  }
});

describe('another installation', () => {
  it('a database restored onto another computer quarantines the unfinished operation: shown, never replayed', async () => {
    const from = newDataDir();
    const run = await runOperation(fieldSet, from, 'after-remote', 1);
    const to = newDataDir();
    copyFileSync(join(from, STATE_DB_FILENAME), join(to, STATE_DB_FILENAME));
    for (const side of ['-wal', '-shm']) {
      try {
        copyFileSync(join(from, STATE_DB_FILENAME + side), join(to, STATE_DB_FILENAME + side));
      } catch {
        /* no side file */
      }
    }
    writeFileSync(join(to, STATE_INITIALIZED_FILENAME), '{}\n');
    const store = newStore(to);
    const journal = new OperationJournal(store);
    const writes = fake.issueWritesForTests();
    const settle = await journal.settleInterrupted();
    const op = await journal.get(run.operationId as string);
    let refused = '';
    try {
      await journal.reconcile(run.operationId as string, (o) => fieldSet.observe(o));
    } catch (e) {
      refused = (e as { code?: string }).code ?? 'error';
    }
    verdict(
      'quarantine on another installation',
      { status: 'quarantined', settled: 0, reconcile: 'not-reconcilable', recoveryWrites: 0, sends: 1 },
      { status: op?.status, settled: settle.settled.length, reconcile: refused, recoveryWrites: fake.issueWritesForTests() - writes, sends: sent.get(run.operationId as string) },
      op,
    );
  });
});
