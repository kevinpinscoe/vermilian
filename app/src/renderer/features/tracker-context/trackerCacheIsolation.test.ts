import { describe, expect, it } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { adoptTrackerContext, contextUnchanged, currentTrackerContext, isTrackerDataKey } from './trackerCacheIsolation';
import { TRACKER_CONTEXT_QUERY_KEY } from './trackerContext';

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });

/** A read the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('isTrackerDataKey (VERM-248)', () => {
  it.each([
    [['youtrack', 'projects']],
    [['youtrack', 'issues', 'TEST']],
    [['youtrack', 'issues', 'TEST', 'all']],
    [['youtrack', 'issue', '2-1', '1.0']],
    [['youtrack', 'search', 'TEST', 'q']],
    [['youtrack', 'project-field-values', 'ws', 'TEST']],
    [['youtrack', 'create-field-options', 'ws', '0-1']],
    [['youtrack', 'master-plan', 'ws']],
    [['youtrack', 'daily-review-completed', 'ws']],
    [['youtrack', 'priority-orders']],
    [['jira', 'my-open-issues']],
    [['workspace', 'jira-issues', 'ws', 'DEMO', false]],
    [['workspace', 'jira-issue-detail', 'ws', 'DEMO-1', '1.0']],
    [['workspace', 'jira-projects', 'ws']],
    [['workspace', 'jira-boards', 'ws']],
    [['workspace', 'jira-runway', 'ws']],
    [['workspace', 'jira-poll', 'ws', 'DEMO', false]],
    [['runway-tickets', 'ws', '1.0']],
  ])('tracker data: %j', (key) => {
    expect(isTrackerDataKey(key)).toBe(true);
  });

  it.each([
    [['config']],
    [['cred-status']],
    [['credential-ref-status', 'jira-cc']],
    [['credential-ref-save-error', 'jira-cc']],
    [['tracker-context']],
    [['workspace', 'config']],
    [['workspace', 'active']],
    [['workspace', 'storage-status']],
    [['board-config', 'ws', '0-1']],
    [['runway-items', 'ws']],
    [['priorityDesk', 'dismissals']],
  ])('local data, left alone: %j', (key) => {
    expect(isTrackerDataKey(key)).toBe(false);
  });
});

describe('adoptTrackerContext (VERM-248, ADR-0015 D14)', () => {
  async function seeded() {
    const qc = client();
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    for (const [key, data] of [
      [['youtrack', 'projects'], ['projects under A']],
      [['youtrack', 'issues', 'TEST'], ['issues under A']],
      [['workspace', 'jira-issues', 'ws', 'DEMO', false], { ok: true, issues: ['A'] }],
      [['config'], { youtrackUrl: 'x' }],
      [['board-config', 'ws', '0-1'], { boardId: '0-1' }],
      [['runway-items', 'ws'], { ok: true, items: [] }],
    ] as const) {
      await qc.prefetchQuery({ queryKey: [...key], queryFn: async () => data });
    }
    return qc;
  }

  it('a new context drops every tracker-data cache and keeps local data', async () => {
    const qc = await seeded();
    await adoptTrackerContext(qc, '1.1');
    expect(currentTrackerContext(qc)).toBe('1.1');
    expect(qc.getQueryData(['youtrack', 'projects'])).toBeUndefined();
    expect(qc.getQueryData(['youtrack', 'issues', 'TEST'])).toBeUndefined();
    expect(qc.getQueryData(['workspace', 'jira-issues', 'ws', 'DEMO', false])).toBeUndefined();
    expect(qc.getQueryData(['config'])).toEqual({ youtrackUrl: 'x' });
    expect(qc.getQueryData(['board-config', 'ws', '0-1'])).toEqual({ boardId: '0-1' });
    expect(qc.getQueryData(['runway-items', 'ws'])).toEqual({ ok: true, items: [] });
  });

  it('the same context resets nothing', async () => {
    const qc = await seeded();
    await adoptTrackerContext(qc, '1.0');
    expect(qc.getQueryData(['youtrack', 'projects'])).toEqual(['projects under A']);
  });

  it('the first context seen resets nothing', async () => {
    const qc = client();
    await qc.prefetchQuery({ queryKey: ['youtrack', 'projects'], queryFn: async () => ['p'] });
    await adoptTrackerContext(qc, '1.0');
    expect(currentTrackerContext(qc)).toBe('1.0');
    expect(qc.getQueryData(['youtrack', 'projects'])).toEqual(['p']);
  });

  it('a read in flight under the old context is cancelled, and its late answer is never stored', async () => {
    const qc = client();
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    const old = deferred<string[]>();
    void qc.fetchQuery({ queryKey: ['youtrack', 'issues', 'TEST'], queryFn: () => old.promise }).catch(() => {});
    await adoptTrackerContext(qc, '1.1');
    old.resolve(['read under A']);
    await Promise.resolve();
    expect(qc.getQueryData(['youtrack', 'issues', 'TEST'])).toBeUndefined();
  });

  it('an active query reads again under the new context, and shows nothing from the old one meanwhile', async () => {
    const qc = client();
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    let answer = 'A';
    const observer = new QueryObserver(qc, { queryKey: ['youtrack', 'projects'], queryFn: async () => [`projects under ${answer}`] });
    const seen: unknown[] = [];
    const unsubscribe = observer.subscribe((r) => seen.push(r.data));
    await expect.poll(() => qc.getQueryData(['youtrack', 'projects'])).toEqual(['projects under A']);
    answer = 'B';
    seen.length = 0;
    await adoptTrackerContext(qc, '1.1');
    expect(qc.getQueryData(['youtrack', 'projects'])).toEqual(['projects under B']);
    expect(seen).not.toContainEqual(['projects under A']);
    unsubscribe();
  });

  it('contextUnchanged guards a rollback taken under an earlier context', async () => {
    const qc = client();
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    const taken = currentTrackerContext(qc);
    expect(contextUnchanged(qc, taken)).toBe(true);
    await adoptTrackerContext(qc, '1.1');
    expect(contextUnchanged(qc, taken)).toBe(false);
  });
});
