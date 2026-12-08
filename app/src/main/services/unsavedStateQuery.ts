// Asking the renderer what is unsaved right now (VERM-230).
//
// The renderer reports its unsaved state whenever it changes, but the report
// travels asynchronously: a window close or quit can reach the main process
// first, and the cached state then says nothing is unsaved. Before acting on
// a clean cached state, the quit pipeline asks the renderer and waits for its
// answer. The renderer handles the question after everything it was already
// doing, so the answer includes the edit that has just been typed.
//
// The question has no timeout. When the renderer cannot answer (its window is
// destroyed, its process has gone or it stops responding), the caller settles
// every outstanding question with the state it already holds.
//
// Pure TypeScript: no Electron.

import type { UnsavedState } from '../../shared/quitGuard';

export interface UnsavedStateQuery {
  /** Sends a question through `send` and resolves with the renderer's answer. */
  ask(send: (id: number) => void): Promise<UnsavedState>;
  /** The renderer's answer to question `id`; false when no such question is open. */
  answer(id: unknown, state: UnsavedState): boolean;
  /** Settles every open question with `state`: the renderer cannot answer. */
  settleAll(state: UnsavedState): void;
  /** How many questions are open. */
  readonly open: number;
}

export function createUnsavedStateQuery(): UnsavedStateQuery {
  let next = 0;
  const pending = new Map<number, (s: UnsavedState) => void>();
  return {
    ask(send) {
      const id = ++next;
      const answered = new Promise<UnsavedState>((resolve) => pending.set(id, resolve));
      send(id);
      return answered;
    },
    answer(id, state) {
      if (typeof id !== 'number') return false;
      const resolve = pending.get(id);
      if (!resolve) return false;
      pending.delete(id);
      resolve(state);
      return true;
    },
    settleAll(state) {
      const all = [...pending.values()];
      pending.clear();
      for (const resolve of all) resolve(state);
    },
    get open() {
      return pending.size;
    },
  };
}
