import { describe, expect, it } from 'vitest';
import type { ActiveWorkspaceContext, SetActiveWorkspaceResult } from '../shared/activeWorkspace';
import { createWorkspaceSwitchQueue, type WorkspaceSwitchIO } from './workspaceSwitchQueue';

const ok = (id: string): SetActiveWorkspaceResult => ({ ok: true, context: { workspaceId: id } as ActiveWorkspaceContext });
const refused: SetActiveWorkspaceResult = { ok: false, message: 'refused' };

function setup() {
  const sent: string[] = [];
  const shown: string[] = [];
  const failed: string[] = [];
  let rechecks = 0;
  const answers: { resolve: (r: SetActiveWorkspaceResult) => void; reject: (e: Error) => void }[] = [];
  const io: WorkspaceSwitchIO = {
    send: (id) => {
      sent.push(id);
      return new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
    },
    apply: (c) => { shown.push(c.workspaceId); },
    fail: (m) => { failed.push(m); },
    recheck: () => { rechecks += 1; },
  };
  const queue = createWorkspaceSwitchQueue();
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { queue, io, sent, shown, failed, answers, settle, rechecks: () => rechecks };
}

describe('workspaceSwitchQueue', () => {
  it('shows a single switch', async () => {
    const t = setup();
    const b = t.queue.request('b', t.io);
    expect(t.queue.target()).toBe('b');
    t.answers[0].resolve(ok('b'));
    expect(await b).toBe(true);
    expect(t.shown).toEqual(['b']);
    expect(t.queue.target()).toBeNull();
  });

  it('sends one call at a time and only the newest waiting choice', async () => {
    const t = setup();
    const b = t.queue.request('b', t.io);
    const c = t.queue.request('c', t.io);
    const a = t.queue.request('a', t.io);
    expect(t.sent).toEqual(['b']);
    expect(t.queue.target()).toBe('a');
    t.answers[0].resolve(ok('b'));
    await t.settle();
    expect(t.sent).toEqual(['b', 'a']);
    t.answers[1].resolve(ok('a'));
    expect(await Promise.all([b, c, a])).toEqual([false, false, true]);
    expect(t.shown).toEqual(['a']);
  });

  it('drops the waiting choice when the one in flight is chosen again', async () => {
    const t = setup();
    const b = t.queue.request('b', t.io);
    void t.queue.request('a', t.io);
    const again = t.queue.request('b', t.io);
    expect(t.queue.target()).toBe('b');
    t.answers[0].resolve(ok('b'));
    expect(await Promise.all([b, again])).toEqual([true, true]);
    expect(t.sent).toEqual(['b']);
    expect(t.shown).toEqual(['b']);
  });

  it('a failure is reported and the waiting choice is still sent', async () => {
    const t = setup();
    void t.queue.request('b', t.io);
    const a = t.queue.request('a', t.io);
    t.answers[0].resolve(refused);
    await t.settle();
    t.answers[1].resolve(ok('a'));
    expect(await a).toBe(true);
    expect(t.failed).toEqual(['refused']);
    expect(t.shown).toEqual(['a']);
  });

  it('shows the overtaken switch when the newer choice fails', async () => {
    const t = setup();
    void t.queue.request('b', t.io);
    const c = t.queue.request('c', t.io);
    t.answers[0].resolve(ok('b'));
    await t.settle();
    t.answers[1].resolve(refused);
    expect(await c).toBe(false);
    expect(t.shown).toEqual(['b']);
  });

  it('a thrown error is reported, rechecked, and does not block the next switch', async () => {
    const t = setup();
    const b = t.queue.request('b', t.io);
    t.answers[0].reject(new Error('boom'));
    expect(await b).toBe(false);
    expect(t.failed).toEqual(['boom']);
    expect(t.rechecks()).toBe(1);
    const c = t.queue.request('c', t.io);
    t.answers[1].resolve(ok('c'));
    expect(await c).toBe(true);
  });

  it('a send that throws before its first await does not block the next switch', async () => {
    const t = setup();
    const broken = { ...t.io, send: () => { throw new Error('no bridge'); } };
    expect(await t.queue.request('b', broken)).toBe(false);
    const c = t.queue.request('c', t.io);
    t.answers[0].resolve(ok('c'));
    expect(await c).toBe(true);
  });

  it('a choice made while a result is being shown is sent', async () => {
    const t = setup();
    let finish!: () => void;
    const slow = { ...t.io, apply: (c: ActiveWorkspaceContext) => { t.shown.push(c.workspaceId); return new Promise<void>((r) => { finish = r; }); } };
    void t.queue.request('b', slow);
    t.answers[0].resolve(ok('b'));
    await t.settle();
    const a = t.queue.request('a', t.io);
    finish();
    await t.settle();
    t.answers[1].resolve(ok('a'));
    expect(await a).toBe(true);
    expect(t.shown).toEqual(['b', 'a']);
  });
});
