// Deleting a workspace from Manage workspaces (VERM-282). Pure TypeScript.

import type { VermilianConfig } from '../../../shared/workspace';
import type { WorkspaceStorageMode } from '../../../shared/activeWorkspace';

/**
 * Which path a confirmed delete takes. Legacy storage edits the one shared
 * layout. Every other storage keeps one document per workspace, and a layout
 * save never removes one (workspaceLayout.ts), so the delete must go through
 * the delete operation: there it either happens or is refused with a message
 * the confirmation panel shows. Sending it as a layout save instead dropped the
 * workspace from the list for a moment and then brought it back.
 */
export function deleteRouteFor(storage: WorkspaceStorageMode): 'delete-operation' | 'layout' {
  return storage === 'legacy' ? 'layout' : 'delete-operation';
}

/**
 * The layout shown once a delete has succeeded: the workspace is gone at once,
 * whatever any read still in flight answers, and the remaining workspaces keep
 * their order. Null when nothing is shown yet.
 */
export function layoutWithoutWorkspace(config: VermilianConfig | null | undefined, workspaceId: string): VermilianConfig | null {
  if (!config) return null;
  if (!config.workspaces.some((w) => w.id === workspaceId)) return config;
  const workspaces = config.workspaces.filter((w) => w.id !== workspaceId);
  const activeWorkspaceId = config.activeWorkspaceId === workspaceId
    ? (workspaces.slice().sort((a, b) => a.order - b.order)[0]?.id ?? '')
    : config.activeWorkspaceId;
  return { ...config, workspaces, activeWorkspaceId };
}
