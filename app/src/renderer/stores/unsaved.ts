import { create } from 'zustand';

// Editors holding changes the user has not submitted yet (VERM-123). An editor
// registers while it is dirty, through useUnsavedDraft; quitting asks about
// every registered draft and can save each through its own `save`.

export interface UnsavedDraft {
  label: string;
  /** Submits the draft. Resolves false (or throws) when it was not saved. */
  save: () => Promise<boolean> | boolean;
}

interface UnsavedStore {
  drafts: Record<string, UnsavedDraft>;
  /**
   * The quit prompt is open (VERM-157). It takes the focus, and an inline
   * editor that commits on blur must not save behind the prompt's back:
   * the prompt's answer decides.
   */
  promptOpen: boolean;
  register(id: string, draft: UnsavedDraft): void;
  unregister(id: string): void;
  setPromptOpen(open: boolean): void;
}

export const useUnsavedStore = create<UnsavedStore>((set) => ({
  drafts: {},
  promptOpen: false,
  register(id, draft) {
    set((s) => ({ drafts: { ...s.drafts, [id]: draft } }));
  },
  unregister(id) {
    set((s) => {
      if (!(id in s.drafts)) return s;
      const drafts = { ...s.drafts };
      delete drafts[id];
      return { drafts };
    });
  },
  setPromptOpen(open) {
    set((s) => (s.promptOpen === open ? s : { promptOpen: open }));
  },
}));

/** Whether a blur may commit an inline edit: not while the quit prompt has taken the focus. */
export function blurMayCommit(): boolean {
  return !useUnsavedStore.getState().promptOpen;
}
