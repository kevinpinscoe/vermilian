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
const alive = new Set<number>();
let nextPid = 5000;

/** The fake tracker plus the production classifier: what ipc.ts's poster does. */
async function poster(issueId: string, minutes: number): Promise<PostOutcome> {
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
  const s = new TimerCheckpointStore({ dir: () => dir, post: poster, pid, isAlive: (p) => alive.has(p) });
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

describe('definitive answers are classified, and keep VERM-168 handling until part B', () => {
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
    it(`HTTP ${status} is an authentication or permission failure: refused, nothing created, the time kept`, async () => {
      expect(classifyWorklogError({ status, message: 'denied' })).toEqual({ kind: 'refused', cause: 'unauthorized', error: 'denied' });
      await crashWith();
      const b = run();
      faults = [{ create: false, then: 'http', status }];
      expect((await b.recover()).refused).toHaveLength(1);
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
