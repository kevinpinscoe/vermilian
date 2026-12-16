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
// A resolution is asynchronous, so a caller takes a ticket (begin) before it
// starts and passes it to observe (VERM-248 final review). A resolution is
// OBSOLETE once a newer one for the same scope has been observed (overtaken),
// or a Settings credential change or an active-workspace write happened after
// its ticket (expired). An obsolete observation is never recorded, so it can
// never replace the newer identity the next read is compared with. If it
// differs from that identity while nothing has moved the context since its
// ticket, the context moves, so its read is discarded and the renderer asks
// again; otherwise the context has already moved and nothing more happens.
//
// In memory only: nothing about availability or contexts is persisted.
// No Electron import, so the rules run under vitest.

import { createHash } from 'node:crypto';

/** One connection resolution for one scope, taken before it starts (begin). */
export interface ObservationTicket {
  readonly scope: string;
  readonly seq: number;
  readonly generation: number;
  readonly invalidations: number;
  readonly id: string;
}

/** What a read is refused or discarded with when its context is out of date. */
export const SUPERSEDED = { reason: 'superseded', message: 'The tracker connection changed while reading; reading again.' } as const;

export interface TrackerContext {
  /** The current opaque context id. */
  current(): string;
  /** Takes a ticket for one connection resolution of `scope`, before it starts. */
  begin(scope: string): ObservationTicket;
  /**
   * Records the connection a read resolved for `scope`; a change moves the id
   * on. With the resolution's ticket, an obsolete resolution is never
   * recorded (see the header).
   */
  observe(scope: string, material: readonly unknown[], ticket?: ObservationTicket): void;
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
  const issued = new Map<string, number>(); // the last ticket given per scope
  const newest = new Map<string, number>(); // the newest ticket observed per scope
  let epoch = 0;
  let invalidations = 0;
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
    begin(scope) {
      const now = current();
      const seq = (issued.get(scope) ?? 0) + 1;
      issued.set(scope, seq);
      return { scope, seq, generation, invalidations, id: now };
    },
    observe(scope, material, ticket) {
      const now = current();
      const fp = fingerprintOf(material);
      const before = seen.get(scope);
      if (ticket) {
        const expired = ticket.generation !== generation || ticket.invalidations !== invalidations;
        const overtaken = ticket.seq < (newest.get(scope) ?? 0);
        if (expired || overtaken) {
          // Never recorded. Discarded by a context move if none happened since.
          if (ticket.id === now && before !== undefined && before !== fp) {
            epoch += 1;
            publish();
          }
          return;
        }
        newest.set(scope, ticket.seq);
      }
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
      invalidations += 1;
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
