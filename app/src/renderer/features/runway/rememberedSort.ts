// A workspace's remembered sort on this computer (VERM-92, VERM-93), kept in
// app-config.json by workspace ID: `allTasksSorts` for All tasks (YouTrack's
// table and Jira's board), `kanbanSorts` for the Kanban view of YouTrack
// project boards. A local view setting only — never in a Runway snapshot,
// never written to the tracker — and saving it is the only write a sort
// change makes.

import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AppConfig } from '../../../shared/config';
import { withRunwaySort, type RunwaySort } from '../../../shared/runwaySort';
import { CONFIG_QUERY_KEY, useConfig, useSaveConfig } from '../settings/api';

export type RememberedSortSetting = 'allTasksSorts' | 'kanbanSorts';

/**
 * Writes one workspace's remembered sort into the config cache at once, then
 * saves it (VERM-218). A config refetch still in flight is cancelled first and
 * awaited: it read app-config.json before this sort was saved, and landing
 * after the optimistic write it would put the previous sort back.
 */
export async function writeRememberedSort(
  qc: QueryClient,
  setting: RememberedSortSetting,
  workspaceId: string,
  sort: RunwaySort | null,
  save: (entry: { setting: RememberedSortSetting; workspaceId: string; value: RunwaySort | null }) => void,
): Promise<void> {
  await qc.cancelQueries({ queryKey: CONFIG_QUERY_KEY });
  qc.setQueryData<AppConfig>(CONFIG_QUERY_KEY, (cur) =>
    (cur ? { ...cur, [setting]: withRunwaySort(cur[setting] ?? {}, workspaceId, sort) } : cur));
  save({ setting, workspaceId, value: sort });
}

export function useRememberedSort(workspaceId: string, setting: RememberedSortSetting) {
  const config = useConfig();
  const saveConfig = useSaveConfig();
  const queryClient = useQueryClient();
  const saved: RunwaySort | null = (workspaceId && config.data?.[setting]?.[workspaceId]) || null;

  /** Saves this workspace's entry, or removes it with null. The cache follows at once. */
  function save(sort: RunwaySort | null) {
    if (!workspaceId || !config.data) return;
    void writeRememberedSort(queryClient, setting, workspaceId, sort, (entry) =>
      saveConfig.mutate({ patch: {}, entries: [entry] }));
  }

  return { saved, save, ready: Boolean(config.data) };
}
