import { describe, expect, it, vi } from 'vitest';
import { createJiraProviderCache, type BuiltProvider } from './jiraProviderCache';

/** A build the test settles by hand. */
function deferred() {
  let resolve!: (v: BuiltProvider<string>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<BuiltProvider<string>>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('Jira provider cache: an obsolete build after a credential change (VERM-204)', () => {
  it('an obsolete build that succeeds is never returned, observed or re-cached; its caller gets the replacement', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const old = deferred();
    const waiting = cache.acquire('ws', 'k', () => old.promise, observe); // 1. build with the old credential

    cache.clear(); // 2. a credential change in Settings
    const replacement = await cache.acquire('ws', 'k', async () => ({ provider: 'new', credential: 'fp-new' }), observe); // 3.
    expect(replacement).toBe('new');
    expect(observe.mock.calls).toEqual([['fp-new']]);

    old.resolve({ provider: 'old', credential: 'fp-old' }); // 4. the obsolete build completes
    await expect(waiting).resolves.toBe('new'); // never the obsolete provider
    expect(observe.mock.calls.map((c) => c[0])).not.toContain('fp-old');
    const build = vi.fn(async () => ({ provider: 'rebuilt', credential: 'fp-x' }));
    await expect(cache.acquire('ws', 'k', build, observe)).resolves.toBe('new'); // still cached
    expect(build).not.toHaveBeenCalled();
  });

  it('an obsolete build that fails does not remove the newer provider, and its caller gets the replacement', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const old = deferred();
    const waiting = cache.acquire('ws', 'k', () => old.promise, observe);
    cache.clear();
    await cache.acquire('ws', 'k', async () => ({ provider: 'new', credential: 'fp-new' }), observe);

    old.reject({ status: 503, message: 'old probe failed' });
    await expect(waiting).resolves.toBe('new');
    const build = vi.fn(async () => ({ provider: 'rebuilt', credential: 'fp-x' }));
    await expect(cache.acquire('ws', 'k', build, observe)).resolves.toBe('new');
    expect(build).not.toHaveBeenCalled();
    expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp-new', 'fp-new', 'fp-new']);
  });

  it('a current build that fails is removed and its failure thrown', async () => {
    const cache = createJiraProviderCache<string>();
    const failure = { status: 401, message: 'revoked' };
    await expect(cache.acquire('ws', 'k', async () => { throw failure; }, vi.fn())).rejects.toBe(failure);
    await expect(cache.acquire('ws', 'k', async () => ({ provider: 'p2', credential: 'f' }), vi.fn())).resolves.toBe('p2');
  });

  it('a failed request drops the provider only while it is still the cached one', async () => {
    const cache = createJiraProviderCache<string>();
    await cache.acquire('ws', 'k', async () => ({ provider: 'old', credential: 'a' }), vi.fn());
    cache.clear();
    await cache.acquire('ws', 'k', async () => ({ provider: 'new', credential: 'b' }), vi.fn());
    cache.dropIfCurrent('ws', 'old'); // a request on the obsolete provider failed
    const build = vi.fn(async () => ({ provider: 'rebuilt', credential: 'c' }));
    await expect(cache.acquire('ws', 'k', build, vi.fn())).resolves.toBe('new');
    expect(build).not.toHaveBeenCalled();
    cache.dropIfCurrent('ws', 'new');
    await expect(cache.acquire('ws', 'k', build, vi.fn())).resolves.toBe('rebuilt');
  });

  it('a changed connection key replaces the provider', async () => {
    const cache = createJiraProviderCache<string>();
    await cache.acquire('ws', 'k1', async () => ({ provider: 'p1', credential: 'a' }), vi.fn());
    await expect(cache.acquire('ws', 'k2', async () => ({ provider: 'p2', credential: 'a' }), vi.fn())).resolves.toBe('p2');
  });

  it('concurrent callers share one current build', async () => {
    const cache = createJiraProviderCache<string>();
    const d = deferred();
    const build = vi.fn(() => d.promise);
    const a = cache.acquire('ws', 'k', build, vi.fn());
    const b = cache.acquire('ws', 'k', build, vi.fn());
    d.resolve({ provider: 'p', credential: 'f' });
    await expect(Promise.all([a, b])).resolves.toEqual(['p', 'p']);
    expect(build).toHaveBeenCalledOnce();
  });
});
