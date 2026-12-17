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

  it('a current failed resolution drops the provider, and a build in flight when it happened is superseded, never cached', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    await cache.acquire('ws', 'k', async () => ({ provider: 'p1', credential: 'fp' }), observe);
    expect(cache.settleFailure(cache.begin('ws'))).toBe('current');
    const build = vi.fn(async () => ({ provider: 'p2', credential: 'fp' }));
    await expect(cache.acquire('ws', 'k', build, observe)).resolves.toBe('p2');
    expect(build).toHaveBeenCalledTimes(1);

    const slow = deferred();
    const waiting = cache.acquire('ws', 'k2', () => slow.promise, observe);
    expect(cache.settleFailure(cache.begin('ws'))).toBe('current');
    slow.resolve({ provider: 'late', credential: 'fp2' });
    await expect(waiting).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(observe.mock.calls.map((c) => c[0])).not.toContain('fp2');
  });

  it('a failed resolution affects only its own workspace', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    await cache.acquire('a', 'k', async () => ({ provider: 'pa', credential: 'fa' }), observe);
    await cache.acquire('b', 'k', async () => ({ provider: 'pb', credential: 'fb' }), observe);
    expect(cache.settleFailure(cache.begin('a'))).toBe('current');
    const build = vi.fn(async () => ({ provider: 'x', credential: 'fx' }));
    await expect(cache.acquire('b', 'k', build, observe)).resolves.toBe('pb');
    expect(build).not.toHaveBeenCalled();
  });
});

// PR 337 review: the protection starts before credential resolution, which is
// asynchronous. Each case orders the resolutions by hand (begin = resolution
// starts; acquire/settleFailure = it completes), with no timers.
describe('Jira provider cache: supersession across credential resolution (VERM-248 review)', () => {
  const keyOf = (fp: string) => JSON.stringify(['conn', fp]);
  const built = (provider: string, credential: string) => async () => ({ provider, credential });

  it('1. an older resolution completing after a newer successful one never replaces, rebuilds or observes', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const older = cache.begin('ws'); // resolves the old token, slowly
    const newer = cache.begin('ws'); // resolves the rotated token
    await expect(cache.acquire(newer, keyOf('fp-new'), built('new', 'fp-new'), observe)).resolves.toBe('new');
    const oldBuild = vi.fn(built('old', 'fp-old'));
    await expect(cache.acquire(older, keyOf('fp-old'), oldBuild, observe)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(oldBuild).not.toHaveBeenCalled();
    expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp-new']);
    const probe = vi.fn(built('x', 'fp-new'));
    await expect(cache.acquire('ws', keyOf('fp-new'), probe, observe)).resolves.toBe('new'); // still cached
    expect(probe).not.toHaveBeenCalled();
  });

  it('1b. an older resolution of the very same credential joins the newer provider (no extra build, nothing replaced)', async () => {
    const cache = createJiraProviderCache<string>();
    const older = cache.begin('ws');
    const newer = cache.begin('ws');
    await cache.acquire(newer, keyOf('fp'), built('p', 'fp'), vi.fn());
    const again = vi.fn(built('p2', 'fp'));
    await expect(cache.acquire(older, keyOf('fp'), again, vi.fn())).resolves.toBe('p');
    expect(again).not.toHaveBeenCalled();
  });

  it('2. an older failed resolution completing after a newer valid provider is installed drops nothing', async () => {
    const cache = createJiraProviderCache<string>();
    const older = cache.begin('ws'); // its credential source will fail
    const newer = cache.begin('ws');
    await cache.acquire(newer, keyOf('fp'), built('valid', 'fp'), vi.fn());
    expect(cache.settleFailure(older)).toBe('overtaken'); // obsolete: the caller records nothing
    const probe = vi.fn(built('x', 'fp'));
    await expect(cache.acquire('ws', keyOf('fp'), probe, vi.fn())).resolves.toBe('valid');
    expect(probe).not.toHaveBeenCalled();
  });

  it('2b. a newer failure after an older resolution began makes the older one obsolete', async () => {
    const cache = createJiraProviderCache<string>();
    const older = cache.begin('ws');
    const newer = cache.begin('ws');
    expect(cache.settleFailure(newer)).toBe('current');
    const oldBuild = vi.fn(built('old', 'fp-old'));
    await expect(cache.acquire(older, keyOf('fp-old'), oldBuild, vi.fn())).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(oldBuild).not.toHaveBeenCalled();
  });

  it('3. a rotation while provider construction is in flight: the old build is never used, observed or cached', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const slow = deferred();
    const first = cache.acquire(cache.begin('ws'), keyOf('fp-old'), () => slow.promise, observe);
    // the token is rotated at its source; the next read resolves the new one
    await expect(cache.acquire(cache.begin('ws'), keyOf('fp-new'), built('new', 'fp-new'), observe)).resolves.toBe('new');
    slow.resolve({ provider: 'old', credential: 'fp-old' });
    await expect(first).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp-new']);
  });

  it('a credential changed in Settings during resolution makes it obsolete (clear)', async () => {
    const cache = createJiraProviderCache<string>();
    const during = cache.begin('ws');
    cache.clear();
    const oldBuild = vi.fn(built('old', 'fp-old'));
    await expect(cache.acquire(during, keyOf('fp-old'), oldBuild, vi.fn())).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(oldBuild).not.toHaveBeenCalled();
    expect(cache.settleFailure(cache.begin('ws'))).toBe('current');
    const failedDuring = cache.begin('ws');
    cache.clear();
    expect(cache.settleFailure(failedDuring)).toBe('expired');
  });

  it('4/5. an active-workspace write during resolution makes it obsolete: it cannot build, install or drop', async () => {
    let generation = 0;
    const cache = createJiraProviderCache<string>({ generation: () => generation });
    await cache.acquire(cache.begin('ws'), keyOf('fp'), built('current', 'fp'), vi.fn());
    const during = cache.begin('ws');
    generation += 1; // writeStoredActiveWorkspaceId moved the generation
    const build = vi.fn(built('other', 'fp-other'));
    await expect(cache.acquire(during, keyOf('fp-other'), build, vi.fn())).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    expect(build).not.toHaveBeenCalled();
    const failing = cache.begin('ws');
    generation += 1;
    expect(cache.settleFailure(failing)).toBe('expired');
    await expect(cache.acquire('ws', keyOf('fp'), vi.fn(), vi.fn())).resolves.toBe('current');
  });

  it('tickets are per workspace: another workspace\'s newer resolution supersedes nothing here', async () => {
    const cache = createJiraProviderCache<string>();
    const a = cache.begin('a');
    await cache.acquire(cache.begin('b'), keyOf('fb'), built('pb', 'fb'), vi.fn());
    expect(cache.settleFailure(cache.begin('b'))).toBe('current');
    await expect(cache.acquire(a, keyOf('fa'), built('pa', 'fa'), vi.fn())).resolves.toBe('pa');
  });

  // Concurrent reads of one workspace (a board starts several at once) settle
  // in any order; an overtaken one must still get an answer, not hang as superseded.
  const conn = (k: string) => (JSON.parse(k) as unknown[])[0] === 'conn';

  it('an overtaken failure joins the newer provider for the same connection; nothing is dropped or rebuilt', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const older = cache.begin('ws');
    await cache.acquire(cache.begin('ws'), keyOf('fp'), built('valid', 'fp'), observe);
    expect(cache.settleFailure(older)).toBe('overtaken');
    await expect(cache.joinCurrent(older, conn, observe)).resolves.toBe('valid');
    expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp', 'fp']);
  });

  it('an overtaken failure with no compatible provider installed gets null (its caller reports its own failure)', () => {
    const cache = createJiraProviderCache<string>();
    const older = cache.begin('ws');
    expect(cache.settleFailure(cache.begin('ws'))).toBe('current');
    expect(cache.settleFailure(older)).toBe('overtaken');
    expect(cache.joinCurrent(older, conn, vi.fn())).toBeNull();
  });

  it('an overtaken resolution never joins a provider for another connection', async () => {
    const cache = createJiraProviderCache<string>();
    const older = cache.begin('ws');
    await cache.acquire(cache.begin('ws'), JSON.stringify(['other-site', 'fp']), built('other', 'fp'), vi.fn());
    expect(cache.joinCurrent(older, conn, vi.fn())).toBeNull();
    await expect(cache.acquire(older, keyOf('fp-old'), built('old', 'fp-old'), vi.fn(), conn)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
  });

  it('an overtaken success with the old credential joins the newer provider (never its own)', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const older = cache.begin('ws');
    await cache.acquire(cache.begin('ws'), keyOf('fp-new'), built('new', 'fp-new'), observe);
    const oldBuild = vi.fn(built('old', 'fp-old'));
    await expect(cache.acquire(older, keyOf('fp-old'), oldBuild, observe, conn)).resolves.toBe('new');
    expect(oldBuild).not.toHaveBeenCalled();
    expect(observe.mock.calls.map((c) => c[0])).not.toContain('fp-old');
  });

  it('an expired resolution never joins a provider for another key', async () => {
    const cache = createJiraProviderCache<string>();
    const during = cache.begin('ws');
    cache.clear();
    await cache.acquire(cache.begin('ws'), keyOf('fp-new'), built('new', 'fp-new'), vi.fn());
    expect(cache.joinCurrent(during, conn, vi.fn())).toBeNull();
    await expect(cache.acquire(during, keyOf('fp-old'), built('old', 'fp-old'), vi.fn(), conn)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
  });

  // Expired (a Settings change or a workspace switch) and overtaken (a newer
  // resolution of the same workspace) are different (VERM-248 final review):
  // only an overtaken resolution may join; an expired one stays superseded
  // even when the provider installed since has exactly its own key.
  for (const [what, expire] of [
    ['a credential changed in Settings (clear)', (c: ReturnType<typeof createJiraProviderCache<string>>, g: { n: number }) => { void g; c.clear(); }],
    ['the active workspace was written (generation)', (c: ReturnType<typeof createJiraProviderCache<string>>, g: { n: number }) => { void c; g.n += 1; }],
  ] as const) {
    it(`expired by ${what}: a newly installed provider with the identical key is not joined`, async () => {
      const g = { n: 0 };
      const cache = createJiraProviderCache<string>({ generation: () => g.n });
      const observe = vi.fn();
      const during = cache.begin('ws');
      expire(cache, g);
      await cache.acquire(cache.begin('ws'), keyOf('fp'), built('installed', 'fp'), observe);
      const build = vi.fn(built('own', 'fp'));
      await expect(cache.acquire(during, keyOf('fp'), build, observe, conn)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
      expect(build).not.toHaveBeenCalled();
      expect(observe.mock.calls.map((c) => c[0])).toEqual(['fp']); // the expired one observed nothing
      // its failure is expired too: nothing dropped, nothing joined
      expect(cache.settleFailure(during)).toBe('expired');
      expect(cache.joinCurrent(during, conn, observe)).toBeNull();
      const probe = vi.fn(built('x', 'fp'));
      await expect(cache.acquire('ws', keyOf('fp'), probe, vi.fn())).resolves.toBe('installed'); // still installed
      expect(probe).not.toHaveBeenCalled();
    });
  }

  it('overtaken and expired side by side: the overtaken ticket joins the identical key, the expired one is superseded', async () => {
    let generation = 0;
    const cache = createJiraProviderCache<string>({ generation: () => generation });
    const expiredTicket = cache.begin('ws');
    generation += 1; // a workspace switch
    const overtakenTicket = cache.begin('ws');
    await cache.acquire(cache.begin('ws'), keyOf('fp'), built('installed', 'fp'), vi.fn());
    await expect(cache.acquire(overtakenTicket, keyOf('fp'), vi.fn(built('o', 'fp')), vi.fn(), conn)).resolves.toBe('installed');
    await expect(cache.acquire(expiredTicket, keyOf('fp'), vi.fn(built('e', 'fp')), vi.fn(), conn)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
  });

  it('an expired resolution after a newer one on the identical key still moves nothing: no build, no replace, no drop', async () => {
    const cache = createJiraProviderCache<string>();
    const observe = vi.fn();
    const during = cache.begin('ws');
    cache.clear();
    const fresh = cache.begin('ws');
    await cache.acquire(fresh, keyOf('fp'), built('installed', 'fp'), observe);
    await expect(cache.acquire(during, keyOf('fp'), built('own', 'fp'), observe)).rejects.toMatchObject({ reason: SUPERSEDED.reason });
    cache.dropIfCurrent('ws', 'own'); // its provider was never handed out, so nothing matches
    await expect(cache.acquire('ws', keyOf('fp'), vi.fn(), vi.fn())).resolves.toBe('installed');
    expect(observe).toHaveBeenCalledTimes(1);
  });
});
