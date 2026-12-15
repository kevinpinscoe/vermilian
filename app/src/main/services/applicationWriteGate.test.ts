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

describe('application write gate: ownership ends with the turn', () => {
  // One full event-loop turn, not a timed wait.
  const settle = () => new Promise<void>((r) => setImmediate(r));

  /**
   * Runs a turn that leaves behind a callback inheriting its async context:
   * `release()` fires the callback after the turn has finished, and the
   * callback attempts `write` through the gate.
   */
  function leaveStaleCallback(gate: ApplicationWriteGate, outcome: 'return' | 'throw' | 'reject') {
    const later = deferred();
    let sawInside: boolean | undefined;
    let staleWrite!: Promise<unknown>;
    const fired = deferred();
    const attempt = (write: () => Promise<unknown>) => {
      staleWrite = new Promise((resolve) => {
        void later.promise.then(() => {
          sawInside = gate.inside();
          resolve(write().catch((e: unknown) => e));
          fired.resolve();
        });
      });
    };
    return {
      turn: (write: () => Promise<unknown>) =>
        gate.run(() => {
          attempt(write); // registered inside the turn: inherits its context
          if (outcome === 'throw') throw new Error('outer failed');
          if (outcome === 'reject') return Promise.reject(new Error('outer rejected'));
          return 'outer done';
        }, 'none'),
      release: async () => { later.resolve(); await fired.promise; },
      result: () => staleWrite,
      sawInside: () => sawInside,
    };
  }

  it('6. an awaited nested write completes inline without deadlock, under run and exclusive', async () => {
    const gate = new ApplicationWriteGate(source({}));
    const log: string[] = [];
    await gate.exclusive(async () => {
      await gate.run(async () => {
        await gate.run(() => { log.push('depth 2'); }, { workspaces: ['ws-a'] });
        log.push('depth 1');
      }, { workspaces: ['ws-b'] });
      log.push('outer');
    });
    expect(log).toEqual(['depth 2', 'depth 1', 'outer']);
  });

  it('7. a delayed callback from a finished turn has no ownership: it takes a new turn and repeats the lock check', async () => {
    let state: WorkspaceLockState = unlocked;
    const gate = new ApplicationWriteGate(() => ({ lockState: () => state }));
    const stale = leaveStaleCallback(gate, 'return');
    let wrote = false;
    await stale.turn(() => gate.run(() => { wrote = true; }, { workspaces: ['ws-a'] }));
    state = { state: 'locked', operationId: 'op-late', reason: 'locked after the turn ended' };
    await stale.release();
    expect(stale.sawInside()).toBe(false);
    expect(await stale.result()).toMatchObject({ code: 'workspace-locked', operationId: 'op-late' });
    expect(wrote).toBe(false);
  });

  it('8. a stale callback cannot write while another operation owns the gate', async () => {
    const gate = new ApplicationWriteGate(source({}));
    const stale = leaveStaleCallback(gate, 'return');
    const log: string[] = [];
    await stale.turn(() => gate.run(() => { log.push('stale write'); }, { workspaces: ['ws-a'] }));
    const hold = deferred();
    const owner = gate.exclusive(async () => { log.push('owner start'); await hold.promise; log.push('owner end'); });
    await settle();
    await stale.release();
    await settle();
    expect(log).toEqual(['owner start']); // queued behind the owner, not inline
    hold.resolve();
    await owner;
    await stale.result();
    expect(log).toEqual(['owner start', 'owner end', 'stale write']);
  });

  it('9. a turn that throws or rejects ends its ownership too', async () => {
    for (const outcome of ['throw', 'reject'] as const) {
      const gate = new ApplicationWriteGate(source({}));
      const stale = leaveStaleCallback(gate, outcome);
      const log: string[] = [];
      await expect(stale.turn(() => gate.run(() => { log.push('stale write'); }, 'none'))).rejects.toThrow(/outer/);
      const hold = deferred();
      const owner = gate.exclusive(async () => { await hold.promise; log.push('owner'); });
      await stale.release();
      expect(stale.sawInside()).toBe(false);
      await settle();
      expect(log).toEqual([]);
      hold.resolve();
      await owner;
      await stale.result();
      expect(log).toEqual(['owner', 'stale write']);
    }
  });

  it('10. nested writes keep every workspace lock check, inside run and inside exclusive', async () => {
    const gate = new ApplicationWriteGate(source({ 'ws-a': { state: 'locked', operationId: 'op-3', reason: 'x' } }));
    const ran: string[] = [];
    const inRun = await gate.run(() => gate.run(() => { ran.push('run'); }, { workspaces: ['ws-b', 'ws-a'] }).catch((e: unknown) => e), { workspaces: ['ws-b'] });
    const inExclusive = await gate.exclusive(() => gate.run(() => { ran.push('exclusive'); }, { workspaces: ['ws-a'] }).catch((e: unknown) => e));
    expect(inRun).toMatchObject({ code: 'workspace-locked', operationId: 'op-3' });
    expect(inExclusive).toBeInstanceOf(WorkspaceWriteRefusedError);
    expect(ran).toEqual([]);
  });
});
