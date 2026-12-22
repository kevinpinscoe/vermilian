import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSignalTerminator, quitWithDeadline } from './signalTerminate';

describe('ending on a termination signal (VERM-204)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const deps = (settle: () => Promise<unknown>) => {
    const calls: string[] = [];
    return {
      calls,
      d: {
        settle: () => { calls.push('settle'); return settle(); },
        markFinal: () => calls.push('final'),
        quit: () => calls.push('quit'),
        exit: (c: number) => calls.push(`exit ${c}`),
      },
    };
  };

  it('settles first, then quits past every question', async () => {
    const { calls, d } = deps(() => Promise.resolve());
    await createSignalTerminator()(d);
    expect(calls).toEqual(['settle', 'final', 'quit']);
  });

  it('quits after the settle limit when settling hangs, and exits hard if the quit does not finish', async () => {
    const { calls, d } = deps(() => new Promise(() => undefined));
    const done = createSignalTerminator()({ ...d, settleMs: 5_000, hardExitMs: 10_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toEqual(['settle']);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(['settle', 'final', 'quit']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(['settle', 'final', 'quit', 'exit 0']);
  });

  it('a failed settle still quits', async () => {
    const { calls, d } = deps(() => Promise.reject(new Error('offline')));
    await createSignalTerminator()(d);
    expect(calls).toEqual(['settle', 'final', 'quit']);
  });

  it('a settle that throws synchronously still quits', async () => {
    const { calls, d } = deps(() => { throw new Error('boom'); });
    await createSignalTerminator()(d);
    expect(calls).toEqual(['settle', 'final', 'quit']);
  });

  it('a second signal while the first is handled changes nothing', async () => {
    const { calls, d } = deps(() => Promise.resolve());
    const t = createSignalTerminator();
    await Promise.all([t(d), t(d)]);
    expect(calls).toEqual(['settle', 'final', 'quit']);
  });
});

describe('quitting after a restore (VERM-272)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('quits at once, waiting on nothing, and exits hard if the quit does not finish', () => {
    const calls: string[] = [];
    quitWithDeadline({ quit: () => calls.push('quit'), exit: (c) => calls.push(`exit ${c}`), hardExitMs: 10_000 });
    expect(calls).toEqual(['quit']);
    vi.advanceTimersByTime(9_999);
    expect(calls).toEqual(['quit']);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['quit', 'exit 0']);
  });
});
