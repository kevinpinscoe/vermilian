// Whether the rail's Unassigned section is expanded (VERM-266). It lists every
// project in no folder of the workspace, which can be long enough to bury the
// rest of the rail, so it starts collapsed. The choice is per-machine UI state,
// kept per workspace, like the onboarding banner's dismissal.

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

export function unassignedExpandedKey(workspaceId: string): string {
  return `vermilian:unassigned-expanded:${workspaceId}`;
}

/** Collapsed unless this workspace's section was expanded on this computer. */
export function readUnassignedExpanded(store: KeyValueStore | undefined, workspaceId: string): boolean {
  try {
    return store?.getItem(unassignedExpandedKey(workspaceId)) === '1';
  } catch {
    return false;
  }
}

export function writeUnassignedExpanded(store: KeyValueStore | undefined, workspaceId: string, expanded: boolean): void {
  try {
    store?.setItem(unassignedExpandedKey(workspaceId), expanded ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}
