import { describe, expect, it } from 'vitest';
import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import type { AppConfig } from '../../../shared/config';
import type { RunwaySort } from '../../../shared/runwaySort';
import type { WorkspaceSettingChange } from '../../../shared/workspaceSettings';
import { CONFIG_QUERY_KEY, saveConfigMutationOptions } from '../settings/api';
import { writeRememberedSort } from './rememberedSort';

// VERM-218: a config refetch must never put an older remembered sort back over
// a newer one. The "disk" is a fake app-config.json whose reads and writes are
// each held until the test releases them, so the interleavings are exact.

type Sorts = Record<string, RunwaySort>;
const WS = 'ws-a';
const RUNWAY_DESC: RunwaySort = { key: 'runwayNumber', direction: 'desc' };
const PRIORITY_ASC: RunwaySort = { key: 'priority', direction: 'asc' };
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  let disk: Sorts = {};
  const reads: Array<() => void> = [];
  const writes: Array<() => void> = [];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const observer = new QueryObserver(qc, {
    queryKey: CONFIG_QUERY_KEY,
    // A read sees the file as it is when the read starts.
    queryFn: () => {
      const snapshot = { ...disk };
      return new Promise<AppConfig>((resolve) => reads.push(() => resolve({ allTasksSorts: snapshot } as unknown as AppConfig)));
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  const saveToDisk = (_patch: Partial<AppConfig>, entries?: WorkspaceSettingChange[]) =>
    new Promise<void>((resolve) => writes.push(() => {
      for (const e of entries ?? []) {
        if (e.setting === 'allTasksSorts' && 'workspaceId' in e) {
          const next = { ...disk };
          if (e.value) next[e.workspaceId] = e.value; else delete next[e.workspaceId];
          disk = next;
        }
      }
      resolve();
    }));
  const choose = (sort: RunwaySort) =>
    writeRememberedSort(qc, 'allTasksSorts', WS, sort, (entry) => {
      void new MutationObserver(qc, saveConfigMutationOptions(qc, saveToDisk)).mutate({ patch: {}, entries: [entry] });
    });
  const shown = () => qc.getQueryData<AppConfig>(CONFIG_QUERY_KEY)?.allTasksSorts?.[WS] ?? null;
  const releaseRead = async () => { reads.shift()!(); await flush(); };
  const releaseWrite = async () => { writes.shift()!(); await flush(); };
  return { qc, choose, shown, releaseRead, releaseWrite, reads, writes, disk: () => disk, unsubscribe };
}

describe('remembered sort vs config refetch (VERM-218)', () => {
  it('a refetch already in flight when a new sort is chosen does not put the older sort back', async () => {
    const h = harness();
    await flush();
    await h.releaseRead(); // initial load: no sort

    await h.choose(RUNWAY_DESC);
    await h.releaseWrite(); // A is on disk; its settle starts a refetch
    expect(h.reads).toHaveLength(1); // that refetch is in flight, holding RUNWAY_DESC

    await h.choose(PRIORITY_ASC); // B, while the refetch is still out
    expect(h.shown()).toEqual(PRIORITY_ASC);
    if (h.reads.length) await h.releaseRead(); // the stale answer arrives (if not cancelled)
    expect(h.shown()).toEqual(PRIORITY_ASC);

    await h.releaseWrite(); // B is on disk
    await h.releaseRead();
    expect(h.shown()).toEqual(PRIORITY_ASC);
    expect(h.disk()[WS]).toEqual(PRIORITY_ASC);
    h.unsubscribe();
  });

  it('overlapping saves: the first to settle does not refetch over the second', async () => {
    const h = harness();
    await flush();
    await h.releaseRead();

    await h.choose(RUNWAY_DESC);
    await h.choose(PRIORITY_ASC); // both saves in flight
    expect(h.shown()).toEqual(PRIORITY_ASC);

    await h.releaseWrite(); // A settles while B is still being saved
    expect(h.reads).toHaveLength(0); // no refetch yet: it would read the file without B
    expect(h.shown()).toEqual(PRIORITY_ASC);

    await h.releaseWrite(); // B settles: now the cache is re-read, once
    expect(h.reads).toHaveLength(1);
    await h.releaseRead();
    expect(h.shown()).toEqual(PRIORITY_ASC);
    h.unsubscribe();
  });

  it('a failed save still re-reads the file, so the cache shows what is really saved', async () => {
    const h = harness();
    await flush();
    await h.releaseRead();
    const qc = h.qc;
    await writeRememberedSort(qc, 'allTasksSorts', WS, PRIORITY_ASC, (entry) => {
      void new MutationObserver(qc, saveConfigMutationOptions(qc, () => Promise.reject(new Error('disk full'))))
        .mutate({ patch: {}, entries: [entry] }).catch(() => {});
    });
    expect(h.shown()).toEqual(PRIORITY_ASC); // optimistic
    await flush();
    expect(h.reads).toHaveLength(1);
    await h.releaseRead();
    expect(h.shown()).toBeNull(); // nothing was saved
    h.unsubscribe();
  });
});
