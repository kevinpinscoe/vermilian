import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceStorageMode } from '../../shared/storageActivation';
import { CONFIG_ARTICLE_CALLS, guardConfigArticles, readingForLegacyImport, setConfigArticleStorageMode } from './configArticleGuard';
import * as real from './youtrack';

function client(mode: WorkspaceStorageMode) {
  setConfigArticleStorageMode(() => mode);
  const calls: string[] = [];
  const raw = Object.fromEntries([...CONFIG_ARTICLE_CALLS, 'findMasterPlanArticle', 'getProjects'].map((n) => [n, async () => { calls.push(n); return n; }]));
  return { calls, yt: guardConfigArticles(raw) as Record<string, () => Promise<string>> };
}
const IMPORT_READS = ['listWorkspaceArticles', 'listMigrationSourceArticles', 'listStorageMarkerArticles'];

describe('configuration articles on a machine-local computer (VERM-254, ADR-0015 D12)', () => {
  afterEach(() => {
    setConfigArticleStorageMode(() => 'legacy');
    vi.restoreAllMocks();
  });

  it('refuses every configuration-article call before anything is sent; tracker data still goes through', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { yt, calls } = client('machine-local');
    for (const c of CONFIG_ARTICLE_CALLS) await expect(yt[c](), c).rejects.toThrow(/not read or written/);
    expect(calls).toEqual([]);
    await yt.getProjects();
    await yt.findMasterPlanArticle();
    expect(calls).toEqual(['getProjects', 'findMasterPlanArticle']);
  });

  it('inside the legacy import allows its three listings only, never a write', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { yt, calls } = client('machine-local');
    await readingForLegacyImport(async () => {
      for (const c of CONFIG_ARTICLE_CALLS) {
        if (IMPORT_READS.includes(c)) await yt[c]();
        else await expect(yt[c](), c).rejects.toThrow(/not read or written/);
      }
    });
    expect(calls).toEqual(IMPORT_READS);
  });

  it('ends the allowance with the import, for a callback it left behind too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { yt, calls } = client('machine-local');
    let release!: () => void;
    const later = new Promise<void>((r) => { release = r; });
    let left!: Promise<string>;
    await readingForLegacyImport(async () => { left = later.then(() => yt.listWorkspaceArticles()); });
    release();
    await expect(left).rejects.toThrow(/not read or written/);
    await expect(yt.listWorkspaceArticles()).rejects.toThrow(/not read or written/);
    expect(calls).toEqual([]);
  });

  it.each(['legacy', 'per-workspace'] as const)('changes nothing under %s storage', async (mode) => {
    const { yt, calls } = client(mode);
    for (const c of CONFIG_ARTICLE_CALLS) await yt[c]();
    expect(calls).toEqual([...CONFIG_ARTICLE_CALLS]);
  });

  it('covers every article call of the YouTrack client, except tracker data', () => {
    // A new article call must be guarded or named here as tracker data.
    const trackerData = ['findMasterPlanArticle', 'getArticleById'];
    const articleCalls = Object.keys(real).filter((n) => /Article/.test(n));
    expect(articleCalls.filter((n) => !trackerData.includes(n)).sort()).toEqual([...CONFIG_ARTICLE_CALLS].sort());
  });
});
