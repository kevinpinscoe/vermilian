// The per-workspace Jira provider cache (VERM-33; race-safe since VERM-204).
//
// A provider is built asynchronously (credential resolution, token probe) and
// kept while the workspace's connection key stays the same. A credential
// change in Settings clears the cache. A build that was already running when
// that happened is OBSOLETE: identity checks against the cache entry make
// sure it can never
//   - be returned to a caller, so no request is dispatched on it;
//   - observe its credential into the tracker context (no spurious change);
//   - be put back into the cache;
//   - remove a newer entry when it fails;
// and a caller waiting on it is moved on to the current entry instead.
// A request failure drops the provider only if it is still the cached one.
// No Electron import, so the rules run under vitest.

export interface BuiltProvider<P> {
  provider: P;
  /** A fingerprint of the credential it was built with (credentialMaterial). */
  credential: string;
}

interface Entry<P> {
  key: string;
  built: Promise<BuiltProvider<P>>;
  resolved?: P;
}

export interface JiraProviderCache<P> {
  /**
   * The current provider for `id` under `key`, building one if needed.
   * `observe` is called with the credential fingerprint of the provider
   * returned, and only for a provider that is still current. Throws the
   * build's failure only when that build is still current.
   */
  acquire(id: string, key: string, build: () => Promise<BuiltProvider<P>>, observe: (credential: string) => void): Promise<P>;
  /** Drops `id`'s provider after a failed request, only if it is still `provider`. */
  dropIfCurrent(id: string, provider: P): void;
  /** A credential changed: every provider, and every build in flight, is obsolete. */
  clear(): void;
}

export function createJiraProviderCache<P>(): JiraProviderCache<P> {
  const entries = new Map<string, Entry<P>>();
  return {
    async acquire(id, key, build, observe) {
      for (;;) {
        let entry = entries.get(id);
        if (!entry || entry.key !== key) {
          entry = { key, built: build() };
          entries.set(id, entry);
        }
        let built: BuiltProvider<P>;
        try {
          built = await entry.built;
        } catch (e) {
          if (entries.get(id) !== entry) continue; // obsolete: never removes a newer entry
          entries.delete(id);
          throw e;
        }
        if (entries.get(id) !== entry) continue; // obsolete: never used, observed or re-cached
        entry.resolved = built.provider;
        observe(built.credential);
        return built.provider;
      }
    },
    dropIfCurrent(id, provider) {
      const entry = entries.get(id);
      if (entry && entry.resolved === provider) entries.delete(id);
    },
    clear() {
      entries.clear();
    },
  };
}
