// VERM-168: the timer checkpoint store never logs the same time twice.
// Each "run" is a TimerCheckpointStore with its own runId and pid over the same
// directory, so shutdown and restart are a new store. fs/promises is wrapped so
// a test can fail or delay a chosen operation (write, rename, read, unlink).
import os from 'node:os';
import path from 'node:path';
import realFs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  failures: new Map<string, Array<NodeJS.ErrnoException>>(),
  delays: new Map<string, number[]>(),
}));

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  const wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      const f = h.failures.get(name)?.shift();
      const d = h.delays.get(name)?.shift();
      if (d) await new Promise((r) => setTimeout(r, d));
      if (f) throw f;
      return fn(...a);
    };
  const wrapped = {
    ...actual,
    writeFile: wrap('writeFile', actual.writeFile),
    rename: wrap('rename', actual.rename),
    readFile: wrap('readFile', actual.readFile),
    unlink: wrap('unlink', actual.unlink),
    readdir: wrap('readdir', actual.readdir),
  };
  return { ...wrapped, default: wrapped };
});

import {
  classifyWorklogError,
  TimerCheckpointStore,
  type PostOutcome,
  type TimerCheckpointData,
} from './timerCheckpoint';

let dir: string;
let posted: Array<{ issueId: string; minutes: number }>;
let answers: PostOutcome[];
const alive = new Set<number>();
let nextPid = 1000;

const errno = (c: string) => Object.assign(new Error(c), { code: c });
const fail = (op: string, ...codes: string[]) => h.failures.set(op, codes.map(errno));

function poster(issueId: string, minutes: number): Promise<PostOutcome> {
  const a = answers.shift() ?? { kind: 'ok' };
  if (a.kind !== 'refused') posted.push({ issueId, minutes }); // ok and unknown both reached YouTrack
  return Promise.resolve(a);
}

/** A run of Vermilian: a fresh store with its own pid, alive until ended. */
function run(): TimerCheckpointStore & { end: () => void; pidNo: number } {
  const pid = nextPid++;
  alive.add(pid);
  const s = new TimerCheckpointStore({ dir: () => dir, post: poster, pid, isAlive: (p) => alive.has(p) });
  return Object.assign(s, { end: () => alive.delete(pid), pidNo: pid });
}

const timer = (workMs: number, startedAt = 5000): TimerCheckpointData => ({
  issueId: '0-1', issueReadableId: 'TEST-1', summary: 'Fix it', worklogType: 'Development',
  checkpointWorkMs: workMs, startedAt,
});
const files = () => realFs.readdirSync(dir).sort();
const live = () => path.join(dir, 'timer-state.json');
const liveRecord = () => JSON.parse(realFs.readFileSync(live(), 'utf8')) as Record<string, unknown>;
const recoveryFiles = () => files().filter((f) => f.startsWith('timer-recovery-'));

beforeEach(() => {
  dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'verm168-store-'));
  posted = [];
  answers = [];
  alive.clear();
  h.failures.clear();
  h.delays.clear();
});
afterEach(() => realFs.rmSync(dir, { recursive: true, force: true }));

describe('a running timer is never recovered', () => {
  it('recovery in the same run (Settings closed and the board shown again) logs nothing and keeps the checkpoint', async () => {
    const r = run();
    await r.recover(); // first board mount
    await r.write(timer(125_000));
    for (let i = 0; i < 3; i++) {
      expect(await r.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    }
    expect(posted).toEqual([]);
    expect(liveRecord()).toMatchObject({ checkpointWorkMs: 125_000, phase: 'running' });
    expect(await r.stopAndLog(timer(130_000), 2)).toEqual({ status: 'logged', minutes: 2 });
    expect(posted).toEqual([{ issueId: '0-1', minutes: 2 }]);
    expect(files()).toEqual([]);
  });

  it('even when the first recovery comes after the timer started, its own checkpoint is skipped', async () => {
    const r = run();
    await r.write(timer(125_000));
    expect(await r.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toEqual([]);
    expect(realFs.existsSync(live())).toBe(true);
  });

  it("a second Vermilian still running owns its checkpoint: another start leaves it alone", async () => {
    const a = run();
    await a.write(timer(125_000));
    const b = run();
    expect(await b.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toEqual([]);
    expect(liveRecord()).toMatchObject({ pid: a.pidNo });
  });

  it('a late checkpoint from a stopped timer is ignored, so no file is left after the stop', async () => {
    const r = run();
    const t = timer(125_000);
    await r.write(t);
    const stop = r.stopAndLog(t, 2);
    const late = r.write({ ...t, checkpointWorkMs: 126_000 }); // a tick already on its way
    await Promise.all([stop, late]);
    expect(files()).toEqual([]);
    const next = run();
    r.end();
    await next.recover();
    expect(posted).toHaveLength(1);
  });
});

describe('a genuine crash is recovered once', () => {
  it('logs the checkpoint once, then never again', async () => {
    const a = run();
    await a.write(timer(185_000));
    a.end(); // crash

    const b = run();
    expect(await b.recover()).toEqual({ logged: [{ issueReadableId: 'TEST-1', minutes: 3 }], refused: [], uncertain: [], held: [] });
    expect(files()).toEqual([]);
    expect(await b.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    b.end();
    await run().recover();
    expect(posted).toEqual([{ issueId: '0-1', minutes: 3 }]);
  });

  it('a checkpoint written by an older Vermilian (no run id) is recovered once', async () => {
    realFs.writeFileSync(live(), JSON.stringify(timer(120_000)));
    const r = run();
    expect((await r.recover()).logged).toEqual([{ issueReadableId: 'TEST-1', minutes: 2 }]);
    expect(files()).toEqual([]);
  });

  it('under a minute of work is removed, not logged', async () => {
    const a = run();
    await a.write(timer(30_000));
    a.end();
    expect(await run().recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('this run starting a new timer during recovery cannot overwrite the recovered time', async () => {
    const a = run();
    await a.write(timer(185_000, 1));
    a.end();
    const b = run();
    answers = [{ kind: 'refused', cause: 'not-sent', error: 'Could not read the work item types.' }];
    const report = await b.recover();
    expect(report.refused).toHaveLength(1);
    await b.write(timer(10_000, 2)); // new timer
    expect(recoveryFiles()).toHaveLength(1);
    b.end();
    const c = run();
    expect((await c.recover()).logged).toEqual([{ issueReadableId: 'TEST-1', minutes: 3 }]);
  });
});

describe('a completed timer is never recovered', () => {
  it('a clear that fails after the worklog was accepted marks the file posted; the next start removes it unposted', async () => {
    const a = run();
    const t = timer(125_000);
    await a.write(t);
    fail('unlink', 'EACCES');
    expect(await a.stopAndLog(t, 2)).toEqual({ status: 'logged', minutes: 2 });
    expect(liveRecord()).toMatchObject({ phase: 'posted' });
    a.end();
    expect(await run().recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toHaveLength(1);
    expect(files()).toEqual([]);
  });

  it('if neither removing nor marking works, the next start asks instead of posting', async () => {
    const a = run();
    const t = timer(125_000);
    await a.write(t);
    // stopAndLog: marker write (writeFile ok, rename ok), post ok, unlink fails, posted-mark rename fails
    h.failures.set('unlink', [errno('EACCES')]);
    h.failures.set('rename', [undefined as unknown as NodeJS.ErrnoException, errno('EIO')]);
    expect((await a.stopAndLog(t, 2)).status).toBe('logged');
    a.end();
    const b = run();
    const report = await b.recover();
    expect(report.logged).toEqual([]);
    expect(report.uncertain).toEqual([expect.objectContaining({ issueReadableId: 'TEST-1', minutes: 2, reason: 'interrupted' })]);
    expect(posted).toHaveLength(1);
  });

  it('a crash after YouTrack accepted the worklog but before the file went is asked about, not re-posted', async () => {
    // What a run leaves if it dies between the accepted post and the clear.
    realFs.writeFileSync(live(), JSON.stringify({ ...timer(125_000), v: 2, phase: 'posting', runId: 'dead', pid: 1, minutes: 2 }));
    const r = run();
    const report = await r.recover();
    expect(report.logged).toEqual([]);
    expect(report.uncertain).toEqual([expect.objectContaining({ minutes: 2, reason: 'interrupted' })]);
    expect(posted).toEqual([]);
  });
});

describe("when YouTrack's answer is unknown", () => {
  it('Stop ends the timer, asks the user, and nothing is re-posted silently', async () => {
    const r = run();
    const t = timer(125_000);
    await r.write(t);
    answers = [{ kind: 'unknown', error: 'fetch failed' }];
    const res = await r.stopAndLog(t, 2);
    expect(res).toMatchObject({ status: 'uncertain', entry: { issueReadableId: 'TEST-1', minutes: 2, reason: 'no-answer' } });
    expect(realFs.existsSync(live())).toBe(false);
    expect(recoveryFiles()).toHaveLength(1);
    await r.write({ ...t, checkpointWorkMs: 130_000 }); // late tick: ignored
    expect(realFs.existsSync(live())).toBe(false);

    // Asked again when the board is shown again, and at the next start; never posted.
    expect((await r.recover()).uncertain).toHaveLength(1);
    r.end();
    const next = run();
    expect((await next.recover()).uncertain).toEqual([expect.objectContaining({ reason: 'no-answer' })]);
    expect(posted).toHaveLength(1);
  });

  it('"It is already logged" removes the time; "Log" posts it once; "Decide later" asks again next start', async () => {
    const r = run();
    answers = [{ kind: 'unknown', error: 'x' }, { kind: 'unknown', error: 'y' }];
    const a = await r.stopAndLog(timer(125_000, 1), 2);
    const b = await r.stopAndLog(timer(185_000, 2), 3);
    if (a.status !== 'uncertain' || b.status !== 'uncertain') throw new Error('expected uncertain');
    expect(posted).toHaveLength(2);

    expect(await r.resolveUncertain(a.entry.id, 'discard')).toEqual({ status: 'discarded' });
    expect(await r.resolveUncertain(b.entry.id, 'later')).toEqual({ status: 'deferred' });
    expect((await r.recover()).uncertain).toEqual([]);
    expect(posted).toHaveLength(2);
    r.end();

    const next = run();
    const report = await next.recover();
    expect(report.uncertain).toEqual([expect.objectContaining({ minutes: 3 })]);
    expect(await next.resolveUncertain(report.uncertain[0].id, 'log')).toEqual({ status: 'logged' });
    expect(posted).toEqual([{ issueId: '0-1', minutes: 2 }, { issueId: '0-1', minutes: 3 }, { issueId: '0-1', minutes: 3 }]);
    expect(files()).toEqual([]);
  });

  it('a recovery whose answer is lost is asked about at the next start, not posted again', async () => {
    const a = run();
    await a.write(timer(125_000));
    a.end();
    const b = run();
    answers = [{ kind: 'unknown', error: 'fetch failed' }];
    expect((await b.recover()).uncertain).toEqual([expect.objectContaining({ reason: 'no-answer' })]);
    b.end();
    expect((await run().recover()).uncertain).toHaveLength(1);
    expect(posted).toHaveLength(1);
  });

  it('a recovery file another running Vermilian is deciding about is left to it', async () => {
    const a = run();
    answers = [{ kind: 'unknown', error: 'x' }];
    await a.stopAndLog(timer(125_000), 2);
    const b = run();
    expect(await b.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    a.end();
    const c = run();
    expect((await c.recover()).uncertain).toHaveLength(1);
  });
});

describe('a refusal keeps what it refused', () => {
  it('a refused Stop keeps the timer checkpoint, so a crash still recovers it once', async () => {
    const a = run();
    const t = timer(125_000);
    answers = [{ kind: 'refused', cause: 'rejected', error: 'Time tracking is disabled' }];
    expect(await a.stopAndLog(t, 2)).toEqual({ status: 'refused', error: 'Time tracking is disabled' });
    expect(liveRecord()).toMatchObject({ phase: 'running', checkpointWorkMs: 125_000 });
    expect(posted).toEqual([]);
    await a.write({ ...t, checkpointWorkMs: 126_000 }); // the timer runs on
    a.end();
    expect((await run().recover()).logged).toEqual([{ issueReadableId: 'TEST-1', minutes: 2 }]);
    expect(posted).toHaveLength(1);
  });

  it('a recovery that failed before sending keeps the file and is tried again at the next start', async () => {
    const a = run();
    await a.write(timer(125_000));
    a.end();
    const b = run();
    answers = [{ kind: 'refused', cause: 'not-sent', error: 'Could not read the work item types.' }];
    expect((await b.recover()).refused).toEqual([{ issueReadableId: 'TEST-1', minutes: 2, error: 'Could not read the work item types.' }]);
    expect(recoveryFiles()).toHaveLength(1);
    b.end();
    expect((await run().recover()).logged).toHaveLength(1);
    expect(files()).toEqual([]);
  });
});

describe('fault injection', () => {
  it('Stop: when the in-flight mark cannot be written, the checkpoint is removed before posting', async () => {
    const r = run();
    const t = timer(125_000);
    await r.write(t);
    fail('writeFile', 'ENOSPC');
    expect(await r.stopAndLog(t, 2)).toEqual({ status: 'logged', minutes: 2 });
    expect(files()).toEqual([]);
    expect(posted).toHaveLength(1);
  });

  it('Stop: when the checkpoint can be neither marked nor removed, nothing is logged and the timer is kept', async () => {
    const r = run();
    const t = timer(125_000);
    await r.write(t);
    fail('rename', 'EIO');
    fail('unlink', 'EACCES', 'EACCES'); // the tmp cleanup and the removal
    const res = await r.stopAndLog(t, 2);
    expect(res.status).toBe('refused');
    expect(posted).toEqual([]);
    expect(liveRecord()).toMatchObject({ phase: 'running' });
  });

  it('a recovery read that fails posts nothing and leaves the file for the next start', async () => {
    const a = run();
    await a.write(timer(125_000));
    a.end();
    fail('readFile', 'EIO'); // reading timer-state.json
    const b = run();
    expect(await b.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toEqual([]);
    b.end();
    expect((await run().recover()).logged).toHaveLength(1);
  });

  it('a recovery file whose mark cannot be written is not posted, and stays for the next start', async () => {
    const a = run();
    await a.write(timer(125_000));
    a.end();
    const b = run();
    // recover: rename live -> recovery, rename -> claimed, then the mark's rename fails
    h.failures.set('rename', [undefined as unknown as NodeJS.ErrnoException, undefined as unknown as NodeJS.ErrnoException, errno('EIO')]);
    expect((await b.recover()).refused).toHaveLength(1);
    expect(posted).toEqual([]);
    b.end();
    expect((await run().recover()).logged).toHaveLength(1);
  });

  it('an unreadable checkpoint is never posted', async () => {
    realFs.writeFileSync(live(), '{"issueId": "0-1", "checkpointWorkMs": 1');
    const r = run();
    expect(await r.recover()).toEqual({ logged: [], refused: [], uncertain: [], held: [] });
    expect(posted).toEqual([]);
  });

  it('a poster that throws is treated as an unknown answer, never as refused', async () => {
    const r = new TimerCheckpointStore({ dir: () => dir, pid: 77, isAlive: () => false, post: () => Promise.reject(new Error('boom')) });
    const res = await r.stopAndLog(timer(125_000), 2);
    expect(res.status).toBe('uncertain');
  });

  it('many interleaved saves, stops and clears finish in call order with no temporary files left', async () => {
    const r = run();
    h.delays.set('writeFile', [30, 0, 20, 0, 10]);
    const t = timer(60_000);
    const ops = [
      r.write({ ...t, checkpointWorkMs: 61_000 }),
      r.write({ ...t, checkpointWorkMs: 62_000 }),
      r.clear(),
      r.write({ ...t, checkpointWorkMs: 63_000 }),
      r.write({ ...t, checkpointWorkMs: 64_000 }),
    ];
    await Promise.all(ops);
    expect(liveRecord()).toMatchObject({ checkpointWorkMs: 64_000 });
    expect(files().filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('classifyWorklogError', () => {
  it('a definitive HTTP refusal, or a failure before sending, is a refusal', () => {
    expect(classifyWorklogError({ status: 400, message: 'Time tracking is disabled' })).toEqual({ kind: 'refused', cause: 'rejected', error: 'Time tracking is disabled' });
    expect(classifyWorklogError({ notSent: true, message: 'fetch failed' }).kind).toBe('refused');
  });

  it('a server error is unknown, not a refusal: YouTrack may have logged it first (VERM-206)', () => {
    expect(classifyWorklogError({ status: 503, message: 'Service Unavailable' })).toEqual({ kind: 'unknown', error: 'Service Unavailable' });
  });

  it('no answer at all is unknown', () => {
    expect(classifyWorklogError(new TypeError('fetch failed'))).toEqual({ kind: 'unknown', error: 'fetch failed' });
    expect(classifyWorklogError(undefined).kind).toBe('unknown');
  });
});

describe('idle (VERM-204: exit on a signal)', () => {
  it('resolves only after a checkpoint write queued before it is on disk', async () => {
    const s = run();
    void s.write(timer(185_000));
    await s.idle();
    expect(liveRecord().checkpointWorkMs).toBe(185_000);
    s.end();
  });
});
