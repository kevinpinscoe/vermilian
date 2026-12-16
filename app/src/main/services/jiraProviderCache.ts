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
// and a caller waiting on it joins the current entry only if that is for the
// same connection key (a same-key credential replacement). A caller never
// builds again once its build is obsolete: if the cache is empty, or holds a
// different connection, it ends as SUPERSEDED, so it cannot restore its old
// connection settings or replace the current provider.
// A request failure drops the provider only if it is still the cached one.
//
// The key includes a fingerprint of the credential, resolved before every
// acquire (VERM-248, ADR-0015 D14): a token replaced behind the same reference,
// inside Vermilian or outside it, is a different key, so the old provider is
// never used again and the new one moves the tracker context on.
//
// Credential resolution is asynchronous too, so the protection starts before
// it does (VERM-248 review): a caller takes a ticket (begin) before resolving,
// and the ticket is OBSOLETE once
//   - a newer ticket for the same workspace has settled (resolved, either way);
//   - a credential changed in Settings (clear) after it was taken; or
//   - the active workspace was written after it was taken (generation).
// An obsolete resolution never builds, replaces, drops or moves the context.
// One OVERTAKEN by a newer resolution (concurrent reads of one workspace) uses
// what that newer resolution installed, when it is for the same connection
// (`compatible`), as a read started now would; with nothing compatible
// installed, a success is superseded and a failure is reported to its own
// caller only. One EXPIRED by a Settings change or a workspace switch is
// superseded, even if the entry installed since has exactly its own key: both
// moved the context, so the renderer has already discarded the read and asks
// again. (A build that becomes obsolete while it is constructed, by a clear
// after its ticket was checked, still hands its caller a same-key replacement,
// as since VERM-204; the guard discards that read.)
// A current failure drops the workspace's provider.
// No Electron import, so the rules run under vitest.

import { SUPERSEDED } from './trackerContext';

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

/** One credential resolution for one workspace, taken before it starts (begin). */
export interface ResolutionTicket {
  readonly id: string;
  readonly seq: number;
  readonly epoch: number;
  readonly generation: number;
}

export interface JiraProviderCache<P> {
  /** Takes a ticket for one credential resolution of `id`, before it starts. */
  begin(id: string): ResolutionTicket;
  /**
   * The current provider for the ticket's workspace under `key`, building one
   * if needed. `observe` is called with the credential fingerprint of the
   * provider returned, and only for a provider that is still current. Throws
   * the build's failure only when that build is still current, and SUPERSEDED
   * when the ticket or its build became obsolete with no current same-key
   * entry to join. A workspace id instead of a ticket takes a fresh ticket.
   * An overtaken ticket joins the current entry if `compatible` accepts its key.
   */
  acquire(
    ticket: ResolutionTicket | string, key: string, build: () => Promise<BuiltProvider<P>>,
    observe: (credential: string) => void, compatible?: (key: string) => boolean,
  ): Promise<P>;
  /**
   * The ticket's resolution failed. 'current': the workspace's provider is
   * dropped (the caller then records the failure). 'overtaken' or 'expired':
   * nothing is changed (see joinCurrent).
   */
  settleFailure(ticket: ResolutionTicket): 'current' | 'overtaken' | 'expired';
  /** For an overtaken ticket: the current provider if `compatible` accepts it; otherwise null. */
  joinCurrent(ticket: ResolutionTicket, compatible: (key: string) => boolean, observe: (credential: string) => void): Promise<P> | null;
  /** Drops `id`'s provider after a failed request, only if it is still `provider`. */
  dropIfCurrent(id: string, provider: P): void;
  /** A credential changed: every provider, every build and every ticket in flight is obsolete. */
  clear(): void;
}

export function createJiraProviderCache<P>(opts: { generation?: () => number } = {}): JiraProviderCache<P> {
  const generation = opts.generation ?? (() => 0);
  const entries = new Map<string, Entry<P>>();
  const issued = new Map<string, number>(); // the last ticket number given per workspace
  const settled = new Map<string, number>(); // the newest ticket settled per workspace
  let epoch = 0; // moved by clear()

  // Cleared, or the active workspace written, since the ticket was taken.
  const expired = (t: ResolutionTicket) => t.epoch !== epoch || t.generation !== generation();
  const overtaken = (t: ResolutionTicket) => t.seq < (settled.get(t.id) ?? 0);

  return {
    begin(id) {
      const seq = (issued.get(id) ?? 0) + 1;
      issued.set(id, seq);
      return { id, seq, epoch, generation: generation() };
    },
    async acquire(given, key, build, observe, compatible) {
      const ticket = typeof given === 'string' ? this.begin(given) : given;
      const id = ticket.id;
      // An expired ticket is superseded, even for an entry with exactly its
      // own key (VERM-248 final review): the Settings change or switch that
      // expired it moved the context, and the renderer reads again.
      if (expired(ticket)) throw { ...SUPERSEDED };
      // Only a current ticket may build; an overtaken one may only join.
      let mayBuild = !overtaken(ticket);
      if (mayBuild) settled.set(id, ticket.seq);
      else {
        const current = entries.get(id)?.key;
        if (current === undefined) throw { ...SUPERSEDED };
        if (current !== key) {
          if (!compatible?.(current)) throw { ...SUPERSEDED };
          key = current; // overtaken: join what the newer resolution installed
        }
      }
      for (;;) {
        let entry = entries.get(id);
        if (!entry || entry.key !== key) {
          if (!mayBuild) throw { ...SUPERSEDED };
          entry = { key, built: build() };
          entries.set(id, entry);
        }
        mayBuild = false; // never again after an obsolete build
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
    settleFailure(ticket) {
      if (expired(ticket)) return 'expired';
      if (overtaken(ticket)) return 'overtaken';
      settled.set(ticket.id, ticket.seq);
      entries.delete(ticket.id);
      return 'current';
    },
    joinCurrent(ticket, compatible, observe) {
      const current = entries.get(ticket.id)?.key;
      if (expired(ticket) || !overtaken(ticket) || current === undefined || !compatible(current)) return null;
      return this.acquire(ticket, current, () => Promise.reject({ ...SUPERSEDED }), observe, compatible);
    },
    dropIfCurrent(id, provider) {
      const entry = entries.get(id);
      if (entry && entry.resolved === provider) entries.delete(id);
    },
    clear() {
      entries.clear();
      epoch += 1;
    },
  };
}
