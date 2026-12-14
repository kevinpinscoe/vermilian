// The application write gate (VERM-247): ordering, nesting and lock refusal.
// Fail-closed cases against a real state database are in stateStore.test.ts.

import { describe, expect, it } from 'vitest';
import { ApplicationWriteGate, WorkspaceWriteRefusedError, lockRefusal, type LockSource } from './applicationWriteGate';
import type { WorkspaceLockState } from './stateDb';

const unlocked: WorkspaceLockState = { state: 'unlocked' };
const source = (states: Record<string, WorkspaceLockState>, all: WorkspaceLockState = unlocked): LockSource => {
  const asked: Array<string | undefined> = [];
  const src = { asked, lockState: (id?: string) => { asked.push(id); return id === undefined ? all : states[id] ?? unlocked; } };
  return () => src;
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

describe('application write gate: ordering', () => {
  it('runs operations one at a time, in arrival order', async () => {
    const gate = new ApplicationWriteGate(source({}));
    const log: string[] = [];
    const hold = deferred();
    const a = gate.run(async () => { log.push('a start'); await hold.promise; log.push('a end'); }, { workspaces: ['ws-a'] });
    const b = gate.run(() => { log.push('b'); }, 'none');
    const c = gate.run(() => { log.push('c'); }, 'all');
    await Promise.resolve();
    expect(log).toEqual(['a start']);
    hold.resolve();
    await Promise.all([a, b, c]);
    expect(log).toEqual(['a start', 'a end', 'b', 'c']);
  });

  it('checks the lock inside the turn: a lock taken while the write waited is seen', async () => {
    let state: WorkspaceLockState = unlocked;
    const gate = new ApplicationWriteGate(() => ({ lockState: () => state }));
    const hold = deferred();
    const first = gate.exclusive(async () => {
      await hold.promise;
      state = { state: 'locked', operationId: 'op-1', reason: 'locked by op-1' }; // a coordinated operation takes the lock
    });
    let ran = false;
    const second = gate.run(() => { ran = true; }, { workspaces: ['ws-a'] });
    hold.resolve();
    await first;
    await expect(second).rejects.toMatchObject({ code: 'workspace-locked', operationId: 'op-1' });
    expect(ran).toBe(false);
  });

  it('a nested write runs inline in the outer turn instead of waiting behind it', async () => {
    const gate = new ApplicationWriteGate(source({}));
    const log: string[] = [];
    await gate.run(async () => {
      log.push('outer');
      await gate.run(() => { log.push('inner'); }, { workspaces: ['ws-a'] });
      log.push('outer end');
    }, 'none');
    expect(log).toEqual(['outer', 'inner', 'outer end']);
    expect(gate.inside()).toBe(false);
  });

  it('a nested write is still lock-checked', async () => {
    const gate = new ApplicationWriteGate(source({ 'ws-a': { state: 'locked', operationId: 'op-2', reason: 'x' } }));
    const inner = await gate.run(() => gate.run(() => 'written', { workspaces: ['ws-a'] }).catch((e: unknown) => e), 'none');
    expect(inner).toBeInstanceOf(WorkspaceWriteRefusedError);
  });

  it('a failed operation reaches its caller and does not block the next', async () => {
    const gate = new ApplicationWriteGate(source({}));
    await expect(gate.run(() => { throw new Error('boom'); }, 'none')).rejects.toThrow('boom');
    await expect(gate.run(() => 'next', 'none')).resolves.toBe('next');
  });
});

describe('application write gate: lock refusal', () => {
  it('a locked workspace is refused with a message naming the operation; others go ahead', async () => {
    const gate = new ApplicationWriteGate(source({ 'ws-a': { state: 'locked', operationId: 'op-import-7', reason: 'This workspace is locked by an unfinished operation (op-import-7)' } }));
    const r = await gate.run(() => 'x', { workspaces: ['ws-b', 'ws-a'] }).catch((e: unknown) => e);
    expect(r).toMatchObject({ code: 'workspace-locked', workspaceId: 'ws-a', operationId: 'op-import-7' });
    expect((r as Error).message).toMatch(/op-import-7/);
    expect((r as Error).message).toMatch(/Nothing was changed/);
    await expect(gate.run(() => 'ok', { workspaces: ['ws-b'] })).resolves.toBe('ok');
  });

  it('an unknown lock state counts as held', async () => {
    const gate = new ApplicationWriteGate(source({ 'ws-a': { state: 'unknown', reason: 'The workspace locks cannot be read' } }));
    await expect(gate.run(() => 'x', { workspaces: ['ws-a'] })).rejects.toMatchObject({ code: 'state-unavailable' });
  });

  it('no state database: every workspace write is refused; a write touching no workspace goes ahead', async () => {
    const gate = new ApplicationWriteGate(() => null);
    await expect(gate.run(() => 'x', { workspaces: ['ws-a'] })).rejects.toMatchObject({ code: 'state-unavailable' });
    await expect(gate.run(() => 'x', 'all')).rejects.toMatchObject({ code: 'state-unavailable' });
    await expect(gate.run(() => 'setting', 'none')).resolves.toBe('setting');
  });

  it('a lock source that throws counts as unreadable, never as unlocked', async () => {
    const gate = new ApplicationWriteGate(() => ({ lockState: () => { throw new Error('disk'); } }));
    await expect(gate.run(() => 'x', { workspaces: ['ws-a'] })).rejects.toMatchObject({ code: 'state-unavailable' });
  });

  it("'all' asks about every workspace at once; the default scope is 'all'", async () => {
    const src = source({}, { state: 'locked', operationId: 'op-9', reason: 'A workspace is locked' });
    const gate = new ApplicationWriteGate(src);
    await expect(gate.run(() => 'x')).rejects.toMatchObject({ code: 'workspace-locked', operationId: 'op-9' });
    expect((src() as unknown as { asked: unknown[] }).asked).toEqual([undefined]);
  });

  it('exclusive runs in turn without a lock check (the lock owner, consistent reads)', async () => {
    const gate = new ApplicationWriteGate(() => null);
    await expect(gate.exclusive(() => 'read')).resolves.toBe('read');
  });

  it('lockRefusal: unlocked passes', () => {
    expect(lockRefusal(unlocked, 'ws-a')).toBeNull();
  });
});
