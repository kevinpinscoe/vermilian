// The tracker context (VERM-204): which connection the affected tracker reads
// were made under, so a ticket response or availability error is never shown
// under another workspace, tracker instance, connection, credential or
// authorization context.
//
// The main process resolves a connection for every read. Each resolution is
// observed here, by scope (the active YouTrack connection, or one workspace's
// own), as a fingerprint of everything that decides what the tracker answers:
// storage mode, workspace, tracker URL, account and credential. The
// fingerprint is a hash kept in this process only; it never crosses IPC.
//
// The renderer sees only an opaque id. It changes when the active workspace
// is written, when a scope's fingerprint differs from the one last seen, or
// when a credential is changed in Settings (invalidate).
// The renderer puts the id in the query keys of the affected reads and sends
// it with each read; a read whose id is out of date is refused before
// anything is sent, a read is checked again once its connection is resolved
// and before it is dispatched (`ensure`), and a read during which the id
// changed is discarded whether it answered or failed (`superseded`), so a late
// response or error from an earlier context never lands in the current one.
//
// In memory only: nothing about availability or contexts is persisted.
// No Electron import, so the rules run under vitest.

import { createHash } from 'node:crypto';

/** What a read is refused or discarded with when its context is out of date. */
export const SUPERSEDED = { reason: 'superseded', message: 'The tracker connection changed while reading; reading again.' } as const;

export interface TrackerContext {
  /** The current opaque context id. */
  current(): string;
  /** Records the connection a read resolved for `scope`; a change moves the id on. */
  observe(scope: string, material: readonly unknown[]): void;
  /** Moves the id on unconditionally: a credential was changed in Settings. */
  invalidate(): void;
  /**
   * Runs one read under the context the renderer expected. Throws SUPERSEDED
   * if `expected` is not current (nothing is read), or if the id changed while
   * the read ran, whether it answered or failed (both are discarded). An
   * unchanged id keeps the read's own failure. `ensure`, given to the read,
   * throws SUPERSEDED if the id has changed since the read began: call it once
   * the connection is resolved, before anything is sent. An absent `expected`
   * (an unaffected caller) gets every check but the first.
   */
  guard<T>(expected: unknown, read: (ensure: () => void) => Promise<T>): Promise<T>;
}

export function fingerprintOf(material: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

export function createTrackerContext(opts: {
  /** The active workspace write count (activeWorkspaceGeneration). */
  generation: () => number;
  /** Called with the new id whenever it changes. */
  onChange?: (id: string) => void;
}): TrackerContext {
  const seen = new Map<string, string>();
  let epoch = 0;
  let generation = opts.generation();
  let last = `${generation}.${epoch}`;

  const id = () => `${generation}.${epoch}`;
  function publish() {
    const now = id();
    if (now !== last) {
      last = now;
      opts.onChange?.(now);
    }
  }
  function current(): string {
    const g = opts.generation();
    if (g !== generation) {
      generation = g;
      publish();
    }
    return id();
  }

  return {
    current,
    observe(scope, material) {
      current();
      const fp = fingerprintOf(material);
      const before = seen.get(scope);
      seen.set(scope, fp);
      if (before !== undefined && before !== fp) {
        epoch += 1;
        publish();
      }
    },
    invalidate() {
      current();
      // Every scope starts afresh: the next connection seen is the new one,
      // not a second change (so the context moves once per Settings change).
      seen.clear();
      epoch += 1;
      publish();
    },
    async guard(expected, read) {
      const start = current();
      if (expected !== undefined && expected !== start) throw { ...SUPERSEDED };
      const ensure = () => {
        if (current() !== start) throw { ...SUPERSEDED };
      };
      let value: Awaited<ReturnType<typeof read>>;
      try {
        value = await read(ensure);
      } catch (e) {
        ensure(); // a failure from an earlier context is discarded too
        throw e;
      }
      ensure();
      return value;
    },
  };
}

/** A credential's fingerprint material: a hash, so the token itself is never kept. */
export function credentialMaterial(token: string): string {
  return fingerprintOf(['credential', token]);
}
