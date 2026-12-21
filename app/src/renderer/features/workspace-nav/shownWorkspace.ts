// Which workspace the rail shows (VERM-268).
//
// The renderer learns this computer's active workspace from the main process,
// so at start-up there is a moment with a layout and no active workspace yet.
// The rail's name and its contents once filled that gap differently: the name
// from the layout's own activeWorkspaceId, the projects from the first
// workspace. While they differed, Add projects opened for a workspace other
// than the one named above it. One rule now decides both.

import type { VermilianConfig, Workspace } from '../../../shared/workspace';

/**
 * The active workspace once known; before that, the one the layout names (the
 * main process resolves it from this computer's stored choice); else the first.
 */
export function shownWorkspace(config: VermilianConfig | null | undefined, activeWorkspaceId: string): Workspace | undefined {
  return (
    config?.workspaces.find((w) => w.id === (activeWorkspaceId || config.activeWorkspaceId)) ??
    config?.workspaces[0]
  );
}

/**
 * Why an Add projects dialog opened for `opened` cannot be saved now that the
 * rail shows `shown`, or null when it can. The project list is always the
 * active workspace's tracker's, and per-workspace storage lets every workspace
 * have its own tracker, so ticks on that list say nothing about another
 * workspace. Legacy workspaces are all on the one configured YouTrack server.
 */
export function openedForAnotherWorkspace(
  opened: Pick<Workspace, 'id' | 'name'>,
  shown: Pick<Workspace, 'id' | 'name'>,
  legacy: boolean,
): string | null {
  if (legacy || opened.id === shown.id) return null;
  return `Vermilian now shows “${shown.name}”, so this list is no longer read for “${opened.name}”. Nothing was saved. Cancel, switch to “${opened.name}” and add the projects there.`;
}
