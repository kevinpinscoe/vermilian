// Find on Runways (VERM-281): the jump from a result to its row. A result
// asks for the jump here; AppShell switches workspace (through the usual
// switch, so a running timer still asks first) and opens the Runway; the
// Runway view scrolls to the row and highlights it, then clears the request.
// Nothing here changes a Runway, a filter or a sort.

import { create } from 'zustand';

export interface RunwayJump {
  workspaceId: string;
  itemId: string;
  /** The ticket as stored, for the hidden-row message. */
  label: string;
  nonce: number;
  /** Set once the view has scrolled to the row; the highlight then lasts RUNWAY_FOCUS_MS. */
  scrolled?: boolean;
}

export const RUNWAY_FOCUS_MS = 4000;

interface RunwayJumpState {
  /** Waiting for the workspace switch and the Runway to open. */
  pending: RunwayJump | null;
  /** The Runway is open: the view scrolls to this row. */
  focus: RunwayJump | null;
  jump(target: Omit<RunwayJump, 'nonce'>): void;
  /** The Runway is open on the pending jump's workspace. */
  opened(): void;
  /** The switch was cancelled (a running timer, Cancel). */
  cancel(): void;
  /** The view has scrolled to the row: the highlight stays a few seconds, whatever re-renders. */
  scrolled(nonce: number): void;
  /** The jump is finished (highlight over, or the row is not shown). */
  done(nonce: number): void;
}

let next = 1;

export const useRunwayJump = create<RunwayJumpState>((set) => ({
  pending: null,
  focus: null,
  jump(target) {
    set({ pending: { ...target, nonce: next++ }, focus: null });
  },
  opened() {
    set((s) => (s.pending ? { pending: null, focus: s.pending } : s));
  },
  cancel() {
    set({ pending: null });
  },
  scrolled(nonce) {
    set((s) => (s.focus?.nonce === nonce ? { focus: { ...s.focus, scrolled: true } } : s));
    setTimeout(() => useRunwayJump.getState().done(nonce), RUNWAY_FOCUS_MS);
  },
  done(nonce) {
    set((s) => (s.focus?.nonce === nonce ? { focus: null } : s));
  },
}));
