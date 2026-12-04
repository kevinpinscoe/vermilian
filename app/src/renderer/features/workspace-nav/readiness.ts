// When the workspace the rail shows is also the main process's (VERM-191).
//
// On first launch the rail renders a default layout at once, before the main
// process has stored it (the optimistic first-launch save, VERM-151 and
// VERM-161). For that moment the main process still has no layout and no
// active workspace: getWorkspaceConfig() answers null and getActiveWorkspace()
// an empty ID. Anything that asks the main process about the workspace (and
// the e2e tests do) must wait until the two agree. The rail exposes this as
// `data-workspace-ready` on its root.

import type { ActiveWorkspaceContext } from '../../../shared/activeWorkspace';
import type { VermilianConfig } from '../../../shared/workspace';

export interface WorkspaceReadinessInput {
  /** The main process's answer to getActiveWorkspace(), if one has arrived. */
  active: Pick<ActiveWorkspaceContext, 'workspaceId' | 'tentative'> | undefined;
  /** The layout the rail shows. */
  config: VermilianConfig | null | undefined;
  /** Layout saves still in flight. */
  savesInFlight: number;
  /** The first-launch layout is shown but could not be stored (VERM-161). */
  unsavedDefault: boolean;
}

/** True once the shown layout is stored and the main process has settled on a workspace in it. */
export function workspaceReady({ active, config, savesInFlight, unsavedDefault }: WorkspaceReadinessInput): boolean {
  if (savesInFlight > 0 || unsavedDefault) return false;
  if (!config || !active || active.tentative || active.workspaceId === '') return false;
  return config.workspaces.some((w) => w.id === active.workspaceId);
}
