import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { projectIssuesQueryKey, refreshAll, refreshKeepingData } from './manualRefresh';

const KEY = ['k'];

/** A client with `first` loaded under KEY and `next` as its following read. */
async function loaded(first: unknown, next: () => Promise<unknown>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const fn = vi.fn().mockResolvedValueOnce(first).mockImplementation(next);
  await qc.prefetchQuery({ queryKey: KEY, queryFn: fn });
  return { qc, fn };
}

describe('refreshKeepingData', () => {
  it('reads past the cache', async () => {
    const { qc, fn } = await loaded({ ok: true, n: 1 }, async () => ({ ok: true, n: 2 }));
    expect(await refreshKeepingData(qc, KEY)).toEqual({ error: null, restored: false });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(KEY)).toEqual({ ok: true, n: 2 });
  });

  it('puts the last good result back when the read answers a failure', async () => {
    const { qc } = await loaded({ ok: true, n: 1 }, async () => ({ ok: false, message: 'Jira is down.' }));
    const at = qc.getQueryState(KEY)?.dataUpdatedAt;
    expect(await refreshKeepingData(qc, KEY)).toEqual({ error: 'Jira is down.', restored: true });
    expect(qc.getQueryData(KEY)).toEqual({ ok: true, n: 1 });
    expect(qc.getQueryState(KEY)?.dataUpdatedAt).toBe(at);
  });

  it('reads the message of a Runway failure, which is in `error`', async () => {
    const { qc } = await loaded({ ok: true }, async () => ({ ok: false, error: 'Timed out.', code: 'network' }));
    expect((await refreshKeepingData(qc, KEY)).error).toBe('Timed out.');
  });

  it.each(['unauthorized', 'credential'])('leaves a rejected credential (%s) in place for the reconnect state', async (reason) => {
    const { qc } = await loaded({ ok: true }, async () => ({ ok: false, reason, message: 'Rejected.' }));
    expect(await refreshKeepingData(qc, KEY)).toEqual({ error: 'Rejected.', restored: false });
    expect(qc.getQueryData(KEY)).toMatchObject({ ok: false, reason });
  });

  it('keeps the data and reports the reason when the read throws', async () => {
    const { qc } = await loaded([1], async () => { throw new Error('Offline'); });
    expect(await refreshKeepingData(qc, KEY)).toEqual({ error: 'Offline', restored: false });
    expect(qc.getQueryData(KEY)).toEqual([1]);
  });

  it('is not a failure when the read is cancelled', async () => {
    const { qc } = await loaded([1], () => new Promise(() => undefined));
    const stop = new QueryObserver(qc, { queryKey: KEY, enabled: true }).subscribe(() => undefined);
    const done = refreshKeepingData(qc, KEY);
    await qc.cancelQueries({ queryKey: KEY });
    expect(await done).toEqual({ error: null, restored: false });
    expect(qc.getQueryData(KEY)).toEqual([1]);
    stop();
  });
});

describe('refreshAll', () => {
  it('names each failed read, and only a restored one when asked', async () => {
    const { qc } = await loaded({ ok: true }, async () => ({ ok: false, message: 'Down.' }));
    await qc.prefetchQuery({ queryKey: ['t'], queryFn: vi.fn().mockResolvedValueOnce(1).mockRejectedValue(new Error('Offline')) });
    expect(await refreshAll(qc, [
      { name: 'A', queryKey: KEY, onlyIfRestored: true },
      { name: 'B', queryKey: ['t'] },
      { name: 'C', queryKey: ['absent'] },
    ])).toEqual(['A: Down.', 'B: Offline']);
    expect(await refreshAll(qc, [{ name: 'B', queryKey: ['t'], onlyIfRestored: true }])).toEqual([]);
  });
});

it('keys the two All tasks lists under the project board prefix, with the tracker context last (VERM-204)', () => {
  expect(projectIssuesQueryKey('TEST', false, '0.0')).toEqual(['youtrack', 'issues', 'TEST', '0.0']);
  expect(projectIssuesQueryKey('TEST', true, '0.0')).toEqual(['youtrack', 'issues', 'TEST', 'all', '0.0']);
  // Another context is another entry, but the board's invalidation prefix still matches both.
  expect(projectIssuesQueryKey('TEST', false, '1.0')).not.toEqual(projectIssuesQueryKey('TEST', false, '0.0'));
  expect(projectIssuesQueryKey('TEST', true, '1.0').slice(0, 3)).toEqual(['youtrack', 'issues', 'TEST']);
});

describe('refreshKeepingData across a tracker context change (VERM-248)', () => {
  it('neither reports the failure nor puts back data read under the old context', async () => {
    const { adoptTrackerContext } = await import('../tracker-context/trackerCacheIsolation');
    const { TRACKER_CONTEXT_QUERY_KEY } = await import('../tracker-context/trackerContext');
    const box: { qc?: QueryClient } = {};
    const { qc } = await loaded({ ok: true, n: 1 }, async () => {
      await adoptTrackerContext(box.qc as QueryClient, '1.1'); // the context moves while the read runs
      return { ok: false, message: 'From the old connection.' };
    });
    box.qc = qc;
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    expect(await refreshKeepingData(qc, KEY)).toEqual({ error: null, restored: false });
    expect(qc.getQueryData(KEY)).not.toEqual({ ok: true, n: 1 });
  });
});
