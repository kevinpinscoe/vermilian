// VERM-206 (VERM-205 part A): a worklog post whose outcome is uncertain is never
// posted again automatically. Only a proven non-submission is retried.
//
// Each scenario runs the real classifier (classifyWorklogError) and the real
// checkpoint store against a fake tracker that records worklog *creation*
// separately from the answer it gives, so every test asserts how many worklogs
// exist, not only what Vermilian was told.
import os from 'node:os';
import path from 'node:path';
import realFs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import {
  classifyWorklogError,
  TimerCheckpointStore,
  type PostOutcome,
  type TimerCheckpointData,
} from './timerCheckpoint';

/** What the tracker does with one post. */
type Fault =
  | { create: true; then: 'ok' }
  | { create: boolean; then: 'http'; status: number }
  | { create: boolean; then: 'drop' }
  | { create: boolean; then: 'timeout' }
  | { create: false; then: 'not-sent'; status?: number };

let dir: string;
let created: Array<{ issueId: string; minutes: number }>;
let faults: Fault[];
let attempts: string[]; // every post Vermilian made, whatever happened to it
let credentialOk: boolean;
let credentialChecks: number;
const alive = new Set<number>();
let nextPid = 5000;

/** The fake tracker plus the production classifier: what ipc.ts's poster does. */
async function poster(issueId: string, minutes: number): Promise<PostOutcome> {
  attempts.push(issueId);
  const f = faults.shift() ?? { create: true, then: 'ok' };
  try {
    if (f.then === 'not-sent') throw { status: f.status, message: 'Could not read the work item types.', notSent: true };
    if (f.create) created.push({ issueId, minutes });
    if (f.then === 'http') throw { status: f.status, message: `HTTP ${f.status}` };
    if (f.then === 'drop') throw new TypeError('fetch failed');
    if (f.then === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    return { kind: 'ok' };
  } catch (e) {
    return classifyWorklogError(e);
  }
}

function run(): TimerCheckpointStore & { end: () => void } {
  const pid = nextPid++;
  alive.add(pid);
  const s = new TimerCheckpointStore({
    dir: () => dir,
    post: poster,
    checkCredential: async () => {
      credentialChecks += 1;
      return credentialOk ? { ok: true as const } : { ok: false as const, error: 'HTTP 401' };
    },
    pid,
    isAlive: (p) => alive.has(p),
  });
  return Object.assign(s, { end: () => alive.delete(pid) });
}

const timer = (workMs = 125_000, startedAt = 7000): TimerCheckpointData => ({
  issueId: '0-1', issueReadableId: 'TEST-1', summary: 'Fix it', worklogType: 'Development',
  checkpointWorkMs: workMs, startedAt,
});
const files = () => realFs.readdirSync(dir).sort();
const liveFile = () => path.join(dir, 'timer-state.json');

beforeEach(() => {
  dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'verm206-'));
  created = [];
  faults = [];
  attempts = [];
  credentialOk = true;
  credentialChecks = 0;
  alive.clear();
});
afterEach(() => realFs.rmSync(dir, { recursive: true, force: true }));

/** A crashed run leaves a plain checkpoint; the next run's recovery posts it. */
async function crashWith(t = timer()) {
  const a = run();
  await a.write(t);
  a.end();
}

const UNCERTAIN: Array<[string, Fault]> = [
  ['created, then HTTP 500', { create: true, then: 'http', status: 500 }],
  ['created, then the connection drops', { create: true, then: 'drop' }],
  ['created, then a timeout', { create: true, then: 'timeout' }],
  ['created, then HTTP 502', { create: true, then: 'http', status: 502 }],
  ['created, then HTTP 503', { create: true, then: 'http', status: 503 }],
  ['created, then HTTP 504', { create: true, then: 'http', status: 504 }],
  ['created, then HTTP 408', { create: true, then: 'http', status: 408 }],
  ['created, then HTTP 429', { create: true, then: 'http', status: 429 }],
  ['created, then an unlisted HTTP 409', { create: true, then: 'http', status: 409 }],
];

describe('an uncertain outcome is never posted again on its own', () => {
  for (const [name, fault] of UNCERTAIN) {
    it(`live Stop — ${name}: the timer ends, the user is asked, and the worklog exists once`, async () => {
      const r = run();
      const t = timer();
      await r.write(t);
      faults = [fault];
      const res = await r.stopAndLog(t, 2);
      expect(res.status).toBe('uncertain');
      expect(created).toHaveLength(1);
      expect(realFs.existsSync(liveFile())).toBe(false);

      // The board shown again, and the next two starts: asked, never posted.
      expect((await r.recover()).uncertain).toHaveLength(1);
      r.end();
      const b = run();
      expect((await b.recover()).uncertain).toHaveLength(1);
      b.end();
      expect((await run().recover()).uncertain).toHaveLength(1);
      expect(created).toHaveLength(1);
    });

    it(`recovery — ${name}: asked at the next start, never re-posted`, async () => {
      await crashWith();
      const b = run();
      faults = [fault];
      const report = await b.recover();
      expect(report.logged).toEqual([]);
      expect(report.refused).toEqual([]);
      expect(report.uncertain).toEqual([expect.objectContaining({ minutes: 2, reason: 'no-answer' })]);
      b.end();
      const c = run();
      expect((await c.recover()).uncertain).toHaveLength(1);
      c.end();
      expect((await run().recover()).uncertain).toHaveLength(1);
      expect(created).toHaveLength(1);
    });
  }

  it('an uncertain answer that created nothing (HTTP 503 before creation) is still asked about, not retried', async () => {
    await crashWith();
    const b = run();
    faults = [{ create: false, then: 'http', status: 503 }];
    expect((await b.recover()).uncertain).toHaveLength(1);
    b.end();
    expect((await run().recover()).uncertain).toHaveLength(1);
    expect(created).toHaveLength(0); // the time is kept, waiting for the user
    expect(files().filter((f) => f.startsWith('timer-recovery-'))).toHaveLength(1);
  });
});

describe('a proven non-submission is retried automatically', () => {
  it('a failure before sending, at recovery: retried at the next start and created once', async () => {
    await crashWith();
    const b = run();
    faults = [{ create: false, then: 'not-sent', status: 503 }];
    const first = await b.recover();
    expect(first.refused).toHaveLength(1);
    expect(first.uncertain).toEqual([]);
    expect(created).toHaveLength(0);
    b.end();
    expect((await run().recover()).logged).toEqual([{ issueReadableId: 'TEST-1', minutes: 2 }]);
    expect(created).toHaveLength(1);
    expect(files()).toEqual([]);
  });

  it('a failure before sending, at a live Stop: the timer is kept and a second Stop creates it once', async () => {
    const r = run();
    const t = timer();
    await r.write(t);
    faults = [{ create: false, then: 'not-sent' }];
    expect((await r.stopAndLog(t, 2)).status).toBe('refused');
    expect(created).toHaveLength(0);
    expect((await r.stopAndLog(t, 2)).status).toBe('logged');
    expect(created).toHaveLength(1);
  });
});

describe('definitive answers are classified; a live Stop keeps the timer, recovery holds the time (VERM-207)', () => {
  for (const status of [400, 404, 410, 422]) {
    it(`HTTP ${status} is a tracker rejection: refused, nothing created, the time kept`, async () => {
      const outcome = classifyWorklogError({ status, message: 'no' });
      expect(outcome).toEqual({ kind: 'refused', cause: 'rejected', error: 'no' });
      const r = run();
      const t = timer();
      await r.write(t);
      faults = [{ create: false, then: 'http', status }];
      expect((await r.stopAndLog(t, 2)).status).toBe('refused');
      expect(JSON.parse(realFs.readFileSync(liveFile(), 'utf8'))).toMatchObject({ phase: 'running', checkpointWorkMs: 125_000 });
      expect(created).toHaveLength(0);
    });
  }

  for (const status of [401, 403]) {
    it(`HTTP ${status} is an authentication or permission failure: held at recovery, nothing created, the time kept`, async () => {
      expect(classifyWorklogError({ status, message: 'denied' })).toEqual({ kind: 'refused', cause: 'unauthorized', error: 'denied' });
      await crashWith();
      const b = run();
      faults = [{ create: false, then: 'http', status }];
      const report = await b.recover();
      expect(report.refused).toEqual([]);
      expect(report.held).toEqual([expect.objectContaining({ cause: 'unauthorized', minutes: 2, error: `HTTP ${status}` })]);
      expect(files().filter((f) => f.startsWith('timer-recovery-'))).toHaveLength(1);
      expect(created).toHaveLength(0);
    });
  }

  it('a failure before sending is classified as not sent', () => {
    expect(classifyWorklogError({ notSent: true, message: 'x' })).toEqual({ kind: 'refused', cause: 'not-sent', error: 'x' });
    expect(classifyWorklogError({ notSent: true, status: 500, message: 'x' })).toEqual({ kind: 'refused', cause: 'not-sent', error: 'x' });
  });
});

describe('human reconciliation: "Was this time logged?"', () => {
  async function uncertainEntry() {
    await crashWith();
    const b = run();
    faults = [{ create: true, then: 'http', status: 500 }];
    const report = await b.recover();
    return { b, id: report.uncertain[0].id };
  }

  it('Yes ("It is already logged"): nothing is posted and the time is not asked about again', async () => {
    const { b, id } = await uncertainEntry();
    expect(await b.resolveUncertain(id, 'discard')).toEqual({ status: 'discarded' });
    b.end();
    expect((await run().recover()).uncertain).toEqual([]);
    expect(created).toHaveLength(1);
    expect(files()).toEqual([]);
  });

  it('No ("It is not there"): exactly one new submission', async () => {
    await crashWith();
    const b = run();
    faults = [{ create: false, then: 'drop' }]; // lost before reaching the tracker
    const report = await b.recover();
    expect(created).toHaveLength(0);
    expect(await b.resolveUncertain(report.uncertain[0].id, 'log')).toEqual({ status: 'logged' });
    expect(created).toHaveLength(1);
    b.end();
    expect((await run().recover()).uncertain).toEqual([]);
    expect(created).toHaveLength(1);
  });

  it('No, and that submission is uncertain too: held again, never posted on its own', async () => {
    const { b, id } = await uncertainEntry();
    faults = [{ create: true, then: 'http', status: 502 }];
    expect((await b.resolveUncertain(id, 'log')).status).toBe('uncertain');
    expect(created).toHaveLength(2); // the user chose to post; nothing more happens on its own
    b.end();
    expect((await run().recover()).uncertain).toHaveLength(1);
    expect(created).toHaveLength(2);
  });

  it('Not sure ("Decide later"): kept, asked again at the next start, nothing posted or lost', async () => {
    const { b, id } = await uncertainEntry();
    expect(await b.resolveUncertain(id, 'later')).toEqual({ status: 'deferred' });
    b.end();
    const report = await run().recover();
    expect(report.uncertain).toEqual([expect.objectContaining({ minutes: 2 })]);
    expect(created).toHaveLength(1);
  });
});

// ─── VERM-207 (VERM-205 part B): held time ──────────────────────────────────

const recoveryRecords = () =>
  files()
    .filter((f) => f.startsWith('timer-recovery-'))
    .map((f) => JSON.parse(realFs.readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>);

const DEFINITIVE: Array<[number, 'rejected' | 'unauthorized']> = [
  [400, 'rejected'], [404, 'rejected'], [410, 'rejected'], [422, 'rejected'],
  [401, 'unauthorized'], [403, 'unauthorized'],
];

/** A crashed timer whose recovery the tracker definitively refuses. */
async function heldEntry(status = 404) {
  await crashWith();
  const b = run();
  faults = [{ create: false, then: 'http', status }];
  const report = await b.recover();
  expect(report.held).toHaveLength(1);
  return { b, id: report.held[0].id };
}

describe('defect 1: a definitively refused recovery is held, never re-posted at the next start', () => {
  for (const [status, cause] of DEFINITIVE) {
    it(`HTTP ${status}: held with its reason, one attempt only across three more starts, the time kept`, async () => {
      await crashWith(timer(185_000, 4242));
      const b = run();
      faults = [{ create: false, then: 'http', status }];
      const report = await b.recover();
      expect(report.logged).toEqual([]);
      expect(report.refused).toEqual([]);
      expect(report.uncertain).toEqual([]);
      expect(report.held).toEqual([
        expect.objectContaining({ issueReadableId: 'TEST-1', minutes: 3, cause, error: `HTTP ${status}`, startedAt: 4242 }),
      ]);
      expect(report.held[0].heldAt).toEqual(expect.any(Number));
      expect(recoveryRecords()).toEqual([
        expect.objectContaining({ phase: 'held', minutes: 3, checkpointWorkMs: 185_000, startedAt: 4242, held: expect.objectContaining({ cause, error: `HTTP ${status}` }) }),
      ]);
      b.end();

      for (let i = 0; i < 3; i++) {
        const c = run();
        const again = await c.recover();
        expect(again.held).toEqual([expect.objectContaining({ minutes: 3, cause })]);
        expect(again.refused).toEqual([]);
        c.end();
      }
      expect(attempts).toHaveLength(1);
      expect(created).toHaveLength(0);
      expect(credentialChecks).toBe(0); // nothing checks or sends on its own
    });
  }

  it('the board shown again in the same run does not re-post or re-claim held time', async () => {
    const { b } = await heldEntry();
    expect((await b.recover()).held).toHaveLength(1);
    expect((await b.recover()).held).toHaveLength(1);
    expect(attempts).toHaveLength(1);
  });
});

describe('scenario 4: a definitive rejection for a deleted or inaccessible ticket', () => {
  it('404: held, not resubmitted; logged to another ticket once on request', async () => {
    const { b, id } = await heldEntry(404);
    b.end();
    const c = run();
    const report = await c.recover();
    expect(attempts).toEqual(['0-1']);
    expect(await c.resolveHeld(report.held[0].id, { type: 'log', issueId: 'TEST-9' })).toEqual({ status: 'logged' });
    expect(report.held[0].id).toBe(id);
    expect(created).toEqual([{ issueId: 'TEST-9', minutes: 2 }]);
    expect(files()).toEqual([]);
    c.end();
    expect(await run().recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(created).toHaveLength(1);
  });

  it('403 (no access to the ticket): held; logging it again is refused again and it stays held', async () => {
    const { b, id } = await heldEntry(403);
    faults = [{ create: false, then: 'http', status: 403 }];
    const r = await b.resolveHeld(id, { type: 'log' });
    expect(r).toEqual({ status: 'held', error: 'HTTP 403', entry: expect.objectContaining({ cause: 'unauthorized', minutes: 2 }) });
    expect(created).toHaveLength(0);
    b.end();
    expect((await run().recover()).held).toHaveLength(1);
    expect(attempts).toHaveLength(2); // the recovery and the user's one request
  });
});

describe('scenario 6: repeated restarts with unresolved outcomes', () => {
  it('held and uncertain time across eight starts: no resubmission, every minute kept, a genuine crash logged once', async () => {
    // Four runs in a row, each crashing with a timer running.
    await crashWith(timer(125_000, 1));
    const b1 = run();
    faults = [{ create: false, then: 'http', status: 410 }]; // held
    expect((await b1.recover()).held).toHaveLength(1);
    await b1.write(timer(245_000, 2));
    b1.end();
    const b2 = run();
    faults = [{ create: true, then: 'http', status: 503 }]; // uncertain, and created
    const second = await b2.recover();
    expect(second.held).toHaveLength(1);
    expect(second.uncertain).toHaveLength(1);
    await b2.write(timer(365_000, 3));
    b2.end();
    const b3 = run();
    faults = [{ create: false, then: 'http', status: 401 }]; // held
    const first = await b3.recover();
    expect(first.held).toHaveLength(2);
    expect(first.uncertain).toHaveLength(1);
    await b3.write(timer(605_000, 4)); // a genuine crash, logged once at the next start
    b3.end();
    const minutes = (r: { held: Array<{ minutes: number }>; uncertain: Array<{ minutes: number }> }) =>
      [...r.held, ...r.uncertain].map((e) => e.minutes).sort((x, y) => x - y);
    let last = first;
    for (let i = 0; i < 5; i++) {
      const c = run();
      last = await c.recover();
      c.end();
    }
    // Four posts in all: one per crashed timer, never a second for any of them.
    expect(attempts).toHaveLength(4);
    expect(created).toHaveLength(2);
    expect(minutes(last)).toEqual([2, 4, 6]);
    expect(last.held.map((h) => h.cause).sort()).toEqual(['rejected', 'unauthorized']);
  });
});

describe('held time: the user decides', () => {
  it('"Log it" to the same ticket: one new submission, created once', async () => {
    const { b, id } = await heldEntry(400);
    expect(await b.resolveHeld(id, { type: 'log' })).toEqual({ status: 'logged' });
    expect(created).toEqual([{ issueId: '0-1', minutes: 2 }]);
    expect(files()).toEqual([]);
    b.end();
    expect((await run().recover()).held).toEqual([]);
  });

  it('"It is already logged": nothing is sent and the time is not asked about again', async () => {
    const { b, id } = await heldEntry();
    expect(await b.resolveHeld(id, { type: 'already-logged' })).toEqual({ status: 'marked-logged' });
    expect(attempts).toHaveLength(1);
    expect(files()).toEqual([]);
    b.end();
    expect((await run().recover()).held).toEqual([]);
  });

  it('"Keep holding": not asked again in this run, asked again at the next start, nothing sent', async () => {
    const { b, id } = await heldEntry();
    expect(await b.resolveHeld(id, { type: 'keep' })).toEqual({ status: 'kept' });
    expect((await b.recover()).held).toEqual([]);
    b.end();
    expect((await run().recover()).held).toEqual([expect.objectContaining({ id, minutes: 2 })]);
    expect(attempts).toHaveLength(1);
  });

  it('"Discard" without an explicit confirmation discards nothing', async () => {
    const { b, id } = await heldEntry();
    const r = await b.resolveHeld(id, { type: 'discard', confirmed: false });
    expect(r.status).toBe('error');
    expect(recoveryRecords()).toEqual([expect.objectContaining({ phase: 'held', minutes: 2 })]);
    expect((await b.recover()).held).toHaveLength(1);
    // A malformed action from the renderer is no confirmation either.
    expect((await b.resolveHeld(id, { type: 'discard' } as never)).status).toBe('error');
    expect(files().filter((f) => f.startsWith('timer-recovery-'))).toHaveLength(1);
  });

  it('"Discard" with the confirmation removes it, sends nothing, and it is not asked about again', async () => {
    const { b, id } = await heldEntry();
    expect(await b.resolveHeld(id, { type: 'discard', confirmed: true })).toEqual({ status: 'discarded' });
    expect(files()).toEqual([]);
    b.end();
    expect((await run().recover()).held).toEqual([]);
    expect(attempts).toHaveLength(1);
  });

  it('a log whose answer is lost after creation becomes uncertain: asked, never re-posted', async () => {
    const { b, id } = await heldEntry();
    faults = [{ create: true, then: 'http', status: 500 }];
    const r = await b.resolveHeld(id, { type: 'log' });
    expect(r).toEqual({ status: 'uncertain', error: 'HTTP 500', entry: expect.objectContaining({ reason: 'no-answer', minutes: 2 }) });
    expect(created).toHaveLength(1);
    b.end();
    const c = await run().recover();
    expect(c.uncertain).toHaveLength(1);
    expect(c.held).toEqual([]);
    expect(created).toHaveLength(1);
    expect(attempts).toHaveLength(2);
  });

  it('a log that fails before sending stays held with its reason, and is not retried on its own', async () => {
    const { b, id } = await heldEntry(404);
    faults = [{ create: false, then: 'not-sent' }];
    const r = await b.resolveHeld(id, { type: 'log' });
    expect(r).toEqual({ status: 'held', error: 'Could not read the work item types.', entry: expect.objectContaining({ cause: 'rejected', error: 'HTTP 404' }) });
    b.end();
    expect((await run().recover()).held).toHaveLength(1);
    expect(attempts).toHaveLength(2);
    expect(created).toHaveLength(0);
  });

  it('an unknown held id changes nothing', async () => {
    const { b } = await heldEntry();
    expect(await b.resolveHeld('nope', { type: 'discard', confirmed: true })).toEqual({ status: 'gone' });
    expect(files().filter((f) => f.startsWith('timer-recovery-'))).toHaveLength(1);
  });
});

describe('held time logged to another ticket', () => {
  it('refused there: still held on its own ticket with its own reason', async () => {
    const { b, id } = await heldEntry(404);
    faults = [{ create: false, then: 'http', status: 404 }];
    const r = await b.resolveHeld(id, { type: 'log', issueId: 'nope-7' });
    expect(r).toEqual({ status: 'held', error: 'HTTP 404', entry: expect.objectContaining({ issueId: '0-1', issueReadableId: 'TEST-1', error: 'HTTP 404' }) });
    expect(attempts).toEqual(['0-1', 'NOPE-7']);
    expect(await b.resolveHeld(id, { type: 'log' })).toEqual({ status: 'logged' });
    expect(created).toEqual([{ issueId: '0-1', minutes: 2 }]);
  });

  it('its answer lost: the question names the ticket it was sent to', async () => {
    const { b, id } = await heldEntry(404);
    faults = [{ create: true, then: 'drop' }];
    const r = await b.resolveHeld(id, { type: 'log', issueId: 'TEST-9' });
    expect(r).toEqual({ status: 'uncertain', error: 'fetch failed', entry: expect.objectContaining({ issueId: 'TEST-9', issueReadableId: 'TEST-9', minutes: 2 }) });
    b.end();
    expect((await run().recover()).uncertain).toEqual([expect.objectContaining({ issueReadableId: 'TEST-9' })]);
    expect(created).toEqual([{ issueId: 'TEST-9', minutes: 2 }]);
  });

  it('its own ticket typed in another case is the same ticket', async () => {
    const { b, id } = await heldEntry(400);
    expect(await b.resolveHeld(id, { type: 'log', issueId: ' test-1 ' })).toEqual({ status: 'logged' });
    expect(created).toEqual([{ issueId: '0-1', minutes: 2 }]);
  });
});

describe('held after an authentication failure: sent only after a passing credential check', () => {
  it('a failing check sends nothing and keeps it held; a passing one sends it once', async () => {
    const { b, id } = await heldEntry(401);
    credentialOk = false;
    const r = await b.resolveHeld(id, { type: 'log' });
    expect(r.status).toBe('held');
    expect(credentialChecks).toBe(1);
    expect(attempts).toHaveLength(1); // only the recovery's own
    credentialOk = true;
    expect(await b.resolveHeld(id, { type: 'log' })).toEqual({ status: 'logged' });
    expect(credentialChecks).toBe(2);
    expect(created).toHaveLength(1);
  });

  it('with no way to check the credential, nothing is sent', async () => {
    await crashWith();
    const pid = nextPid++;
    alive.add(pid);
    const s = new TimerCheckpointStore({ dir: () => dir, post: poster, pid, isAlive: (p) => alive.has(p) });
    faults = [{ create: false, then: 'http', status: 401 }];
    const { held } = await s.recover();
    expect((await s.resolveHeld(held[0].id, { type: 'log' })).status).toBe('held');
    expect(attempts).toHaveLength(1);
  });

  it('a rejection needs no credential check', async () => {
    const { b, id } = await heldEntry(422);
    credentialOk = false;
    expect(await b.resolveHeld(id, { type: 'log' })).toEqual({ status: 'logged' });
    expect(credentialChecks).toBe(0);
  });
});

describe('"Was this time logged?" → No, then YouTrack refuses the new submission', () => {
  it('the time becomes held, not lost and not re-posted', async () => {
    await crashWith();
    const b = run();
    faults = [{ create: false, then: 'drop' }];
    const report = await b.recover();
    faults = [{ create: false, then: 'http', status: 404 }];
    const r = await b.resolveUncertain(report.uncertain[0].id, 'log');
    expect(r).toEqual({ status: 'held', error: 'HTTP 404', entry: expect.objectContaining({ cause: 'rejected', minutes: 2 }) });
    expect((await b.recover()).uncertain).toEqual([]);
    b.end();
    const c = await run().recover();
    expect(c.held).toHaveLength(1);
    expect(c.uncertain).toEqual([]);
    expect(attempts).toHaveLength(2);
    expect(created).toHaveLength(0);
  });
});
