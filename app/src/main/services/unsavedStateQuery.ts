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
// destroyed, its process has gone, it stops responding or its page reloads,
// which loses a question in flight), the caller settles every outstanding
// question with the state it already holds, and marks the renderer
// unanswerable until it can answer again: a question asked meanwhile resolves
// at once with that state. The renderer's events fire on a change, so one
// that is already unresponsive would otherwise never settle a new question.
//
// Pure TypeScript: no Electron.

import type { UnsavedState } from '../../shared/quitGuard';

export interface UnsavedStateQuery {
  /**
   * Sends a question through `send` and resolves with the renderer's answer,
   * or at once with `fallback()` while the renderer cannot answer.
   */
  ask(send: (id: number) => void, fallback: () => UnsavedState): Promise<UnsavedState>;
  /** The renderer's answer to question `id`; false when no such question is open. */
  answer(id: unknown, state: UnsavedState): boolean;
  /** Settles every open question with `state`: the renderer cannot answer. */
  settleAll(state: UnsavedState): void;
  /**
   * Whether the renderer can answer now. While it cannot, `ask` sends nothing
   * and resolves with `fallback()`. Starts answerable.
   */
  setAnswerable(answerable: boolean): void;
  readonly answerable: boolean;
  /** How many questions are open. */
  readonly open: number;
}

export function createUnsavedStateQuery(): UnsavedStateQuery {
  let next = 0;
  const pending = new Map<number, (s: UnsavedState) => void>();
  let answerable = true;
  return {
    ask(send, fallback) {
      if (!answerable) return Promise.resolve(fallback());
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
    setAnswerable(a) {
      answerable = a;
    },
    get answerable() {
      return answerable;
    },
    get open() {
      return pending.size;
    },
  };
}
