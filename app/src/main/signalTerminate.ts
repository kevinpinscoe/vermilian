// Ending on a termination signal (VERM-204). No Electron import, so the unit
// tests drive it directly; window.ts wires it to process signals.

export interface SignalTerminateDeps {
  /** Pending automatic writes and queued timer-checkpoint operations. */
  settle: () => Promise<unknown>;
  /** Lets the quit through the before-quit and window-close guards. */
  markFinal: () => void;
  quit: () => void;
  exit: (code: number) => void;
  settleMs?: number;
  hardExitMs?: number;
}

export const SIGNAL_SETTLE_MS = 5_000;
export const SIGNAL_HARD_EXIT_MS = 10_000;

/**
 * Returns the handler for one process. The first signal waits a bounded time
 * for `settle`, then quits past every question; a hard exit follows if the
 * quit does not finish. Later signals while it runs change nothing.
 */
export function createSignalTerminator(): (deps: SignalTerminateDeps) => Promise<void> {
  let started = false;
  return async (deps) => {
    if (started) return;
    started = true;
    setTimeout(() => deps.exit(0), deps.hardExitMs ?? SIGNAL_HARD_EXIT_MS);
    await Promise.race([
      Promise.resolve().then(deps.settle).catch(() => undefined),
      new Promise((r) => setTimeout(r, deps.settleMs ?? SIGNAL_SETTLE_MS)),
    ]);
    deps.markFinal();
    deps.quit();
  };
}
