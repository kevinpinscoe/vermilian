// One board-settings save as a change to a workspace document (VERM-151).
//
// `base` is the settings the edit was made from. The result is a base/edited
// pair for the three-way merge (workspaceMerge.ts), so settings another
// computer changed meanwhile are kept, and a clash is reported.
//
// Pure TypeScript: no Electron, no React.

import { defaultBoardConfig, type BoardConfig } from './boardConfig';
import { stableStringify } from './workspaceMerge';
import type { WorkspaceDocument } from './workspaceSchema';

export type BoardSavePlan = { ok: true; base: WorkspaceDocument; edited: WorkspaceDocument } | { ok: false; error: string };

export function planBoardSave(doc: WorkspaceDocument, base: BoardConfig, edited: BoardConfig): BoardSavePlan {
  const id = edited.boardId;
  if (base.boardId !== id) return { ok: false, error: 'The board settings were edited from another board. They were not saved.' };
  const withBoard = (b: BoardConfig): WorkspaceDocument => ({ ...doc, boards: { ...doc.boards, [id]: b } });
  if (!(id in doc.boards)) {
    // Nothing stored: the edit must have started from the defaults.
    return stableStringify(base) === stableStringify(defaultBoardConfig(id))
      ? { ok: true, base: doc, edited: withBoard(edited) }
      : { ok: false, error: 'These board settings were reset on another computer. This change was not saved; make it again.' };
  }
  return { ok: true, base: withBoard(base), edited: withBoard(edited) };
}
