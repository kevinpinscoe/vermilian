import { describe, expect, it } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  adoptTrackerContext, contextUnchanged, currentTrackerContext, isTrackerDataKey,
  LOCAL_DATA_ROOTS, LOCAL_WORKSPACE_SUBKEYS, TRACKER_DATA_ROOTS,
} from './trackerCacheIsolation';
import { followTrackerContext, isSuperseded, TRACKER_CONTEXT_QUERY_KEY } from './trackerContext';
import { supersededRead } from './trackerCacheIsolation';
import { rollBack } from '../project-board/api';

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
    [['runway-import-identity', 'ws', 'youtrack|https://yt', '']],
    [['jira-profile']],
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
    [['workspace', 'state-database']],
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

  it('6. the first context resets data read before the context was known (an unidentified context)', async () => {
    const qc = client();
    await qc.prefetchQuery({ queryKey: ['youtrack', 'projects'], queryFn: async () => ['read before any context'] });
    await qc.prefetchQuery({ queryKey: ['config'], queryFn: async () => ({ local: true }) });
    await adoptTrackerContext(qc, '1.0');
    expect(currentTrackerContext(qc)).toBe('1.0');
    expect(qc.getQueryData(['youtrack', 'projects'])).toBeUndefined();
    expect(qc.getQueryData(['config'])).toEqual({ local: true });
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

describe('followTrackerContext: initial adoption (VERM-248 review)', () => {
  function bridge() {
    let push!: (id: string) => void;
    const first = deferred<string>();
    (globalThis as unknown as { window: unknown }).window = {
      vermilian: {
        onTrackerContextChanged: (cb: (id: string) => void) => { push = cb; },
        getTrackerContext: () => first.promise,
      },
    };
    return { push: (id: string) => push(id), first };
  }

  it('the first id is adopted, resetting what was read before it', async () => {
    const qc = client();
    await qc.prefetchQuery({ queryKey: ['youtrack', 'projects'], queryFn: async () => ['unidentified'] });
    const b = bridge();
    followTrackerContext(qc);
    b.first.resolve('0.0');
    await expect.poll(() => currentTrackerContext(qc)).toBe('0.0');
    expect(qc.getQueryData(['youtrack', 'projects'])).toBeUndefined();
  });

  it('a late answer to the first request never overwrites a newer pushed id', async () => {
    const qc = client();
    const b = bridge();
    followTrackerContext(qc);
    b.push('1.1'); // a switch happened before the first answer arrived
    await qc.prefetchQuery({ queryKey: ['youtrack', 'projects'], queryFn: async () => ['read under 1.1'] });
    b.first.resolve('0.0');
    await Promise.resolve();
    await Promise.resolve();
    expect(currentTrackerContext(qc)).toBe('1.1');
    expect(qc.getQueryData(['youtrack', 'projects'])).toEqual(['read under 1.1']);
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('supersededRead is a superseded failure (shown as loading, never retried, never stored)', () => {
    expect(isSuperseded(supersededRead())).toBe(true);
  });
});

describe('8. optimistic rollback never restores another context\'s data (VERM-248 review)', () => {
  it('a failed save after a context change leaves the reset list empty; under the same context it restores', async () => {
    const qc = client();
    qc.setQueryData(TRACKER_CONTEXT_QUERY_KEY, '1.0');
    const before = [{ id: '2-1' }] as never[];
    qc.setQueryData(['youtrack', 'issues', 'TEST'], [{ id: '2-1', optimistic: true }]);
    rollBack(qc, 'TEST', { prevBase: before, context: '1.0' });
    expect(qc.getQueryData(['youtrack', 'issues', 'TEST'])).toEqual(before);

    qc.setQueryData(['youtrack', 'issues', 'TEST'], [{ id: '2-1', optimistic: true }]);
    await adoptTrackerContext(qc, '1.1');
    rollBack(qc, 'TEST', { prevBase: before, context: '1.0' });
    expect(qc.getQueryData(['youtrack', 'issues', 'TEST'])).toBeUndefined();
  });
});

// Every cache must be accounted for (VERM-248 review): each query-key root the
// renderer source names is classified as tracker data or local data, so a new
// cache cannot slip past the reset unclassified.
describe('every renderer cache is accounted for (VERM-248 review)', () => {
  const root = path.resolve(__dirname, '../..');
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return sources(full);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
    });
  }
  const files = sources(root).map((f) => [path.relative(root, f), readFileSync(f, 'utf8')] as const);
  // The first string of every key literal: queryKey: ['x', …] and …_QUERY_KEY = ['x', …] / (…) => ['x', …].
  const KEY_LITERAL = /(?:queryKey:\s*|(?:QUERY_KEY|QueryKey|Key|KEY)\s*=\s*(?:\([^)]*\)\s*=>\s*)?)\[\s*'([^']+)'(?:\s*,\s*'([^']+)')?/g;
  const found = new Map<string, Set<string>>();
  for (const [file, text] of files) {
    for (const m of text.matchAll(KEY_LITERAL)) {
      const key = m[1] === 'workspace' && m[2] ? `workspace/${m[2]}` : m[1];
      found.set(key, (found.get(key) ?? new Set()).add(file));
    }
  }

  it('finds the known caches (the scan works)', () => {
    for (const k of ['youtrack', 'runway-tickets', 'config', 'workspace/jira-issues', 'workspace/config']) expect(found.has(k)).toBe(true);
  });

  it('every root is either tracker data (reset on a context change) or local data', () => {
    const tracker = new Set<string>(TRACKER_DATA_ROOTS);
    const local = new Set<string>(LOCAL_DATA_ROOTS);
    const unclassified = [...found.keys()].filter((k) => {
      if (k.startsWith('workspace/')) {
        const sub = k.slice('workspace/'.length);
        return !sub.startsWith('jira-') && !(LOCAL_WORKSPACE_SUBKEYS as readonly string[]).includes(sub);
      }
      if (k === 'workspace') return false;
      return !tracker.has(k) && !local.has(k);
    });
    expect(unclassified.map((k) => `${k} (${[...(found.get(k) ?? [])].join(', ')})`)).toEqual([]);
    for (const k of TRACKER_DATA_ROOTS) expect(isTrackerDataKey([k])).toBe(true);
    for (const k of LOCAL_DATA_ROOTS) expect(isTrackerDataKey([k])).toBe(false);
  });
});
