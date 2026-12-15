import { describe, expect, it, vi } from 'vitest';
import { createJiraProviderCache, type BuiltProvider } from './jiraProviderCache';
import { SUPERSEDED } from './trackerContext';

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

describe('Jira provider cache: an obsolete acquisition never rebuilds its old connection (VERM-204)', () => {
  for (const outcome of ['succeeds', 'fails'] as const) {
    for (const cleared of [true, false]) {
      it(`connection A ${outcome} after the key changed to B${cleared ? ' (Settings cleared the cache)' : ''}: A is superseded, B stays cached`, async () => {
        const cache = createJiraProviderCache<string>();
        const observe = vi.fn();
        const a = deferred();
        const buildA = vi.fn(() => a.promise);
        const waitingA = cache.acquire('ws', 'key-A', buildA, observe); // 1. A begins
        if (cleared) cache.clear(); // 2. Settings changes the connection key to B
        const b = await cache.acquire('ws', 'key-B', async () => ({ provider: 'B', credential: 'fp-B' }), observe); // 3.
        expect(b).toBe('B');

        if (outcome === 'succeeds') a.resolve({ provider: 'A', credential: 'fp-A' }); // 4.
        else a.reject({ status: 503, message: 'A failed' });
        await expect(waitingA).rejects.toMatchObject(SUPERSEDED); // 5. never A, never rebuilt
        expect(buildA).toHaveBeenCalledOnce();
        expect(observe.mock.calls).toEqual([['fp-B']]);

        const rebuildB = vi.fn(async () => ({ provider: 'B2', credential: 'fp-B2' }));
        await expect(cache.acquire('ws', 'key-B', rebuildB, observe)).resolves.toBe('B'); // 6. B still cached
        expect(rebuildB).not.toHaveBeenCalled();
      });
    }
  }

  for (const outcome of ['succeeds', 'fails'] as const) {
    it(`invalidation before any replacement exists: a build that then ${outcome} is superseded and nothing is rebuilt from it`, async () => {
      const cache = createJiraProviderCache<string>();
      const observe = vi.fn();
      const a = deferred();
      const buildA = vi.fn(() => a.promise);
      const waitingA = cache.acquire('ws', 'key-A', buildA, observe);
      cache.clear();
      if (outcome === 'succeeds') a.resolve({ provider: 'A', credential: 'fp-A' });
      else a.reject({ status: 503, message: 'A failed' });
      await expect(waitingA).rejects.toMatchObject(SUPERSEDED);
      expect(buildA).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
      // Nothing obsolete was cached: the next caller builds from its own, current settings.
      const fresh = vi.fn(async () => ({ provider: 'fresh', credential: 'fp-fresh' }));
      await expect(cache.acquire('ws', 'key-A', fresh, observe)).resolves.toBe('fresh');
      expect(fresh).toHaveBeenCalledOnce();
    });
  }
});

describe('Jira provider cache: credential identity in the key (VERM-248, ADR-0015 D14)', () => {
  // ipc.ts keys a provider by [connection, credential fingerprint], resolving
  // the credential before every acquire.
  const keyOf = (fp: string) => JSON.stringify(['conn', fp]);

  it('a token replaced behind the same reference is a different key: the old provider is never used again', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    await cache.acquire('ws', keyOf('fp-old'), async () => ({ provider: 'old', credential: 'fp-old' }), observe);
    const build = vi.fn(async () => ({ provider: 'new', credential: 'fp-new' }));
    await expect(cache.acquire('ws', keyOf('fp-new'), build, observe)).resolves.toBe('new');
    expect(build).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp-old', 'fp-new']);
  });

  it('drop removes the provider, and a build in flight when it happened is superseded, never cached', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    await cache.acquire('ws', 'k', async () => ({ provider: 'p1', credential: 'fp' }), observe);
    cache.drop('ws');
    const build = vi.fn(async () => ({ provider: 'p2', credential: 'fp' }));
    await expect(cache.acquire('ws', 'k', build, observe)).resolves.toBe('p2');
    expect(build).toHaveBeenCalledTimes(1);

    const slow = deferred();
    const waiting = cache.acquire('ws', 'k2', () => slow.promise, observe);
    cache.drop('ws');
    slow.resolve({ provider: 'late', credential: 'fp2' });
    await expect(waiting).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(observe.mock.calls.map((c) => c[0])).not.toContain('fp2');
  });

  it('drop affects only its own workspace', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    await cache.acquire('a', 'k', async () => ({ provider: 'pa', credential: 'fa' }), observe);
    await cache.acquire('b', 'k', async () => ({ provider: 'pb', credential: 'fb' }), observe);
    cache.drop('a');
    const build = vi.fn(async () => ({ provider: 'x', credential: 'fx' }));
    await expect(cache.acquire('b', 'k', build, observe)).resolves.toBe('pb');
    expect(build).not.toHaveBeenCalled();
  });
});
