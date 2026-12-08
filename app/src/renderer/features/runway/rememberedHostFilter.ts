// A workspace's Runway Affected host filter on this computer (VERM-228), kept
// in app-config.json by workspace ID (`runwayHostFilters`), through the same
// per-workspace change model as the remembered sorts (VERM-167). A local view
// setting only: never in a Runway snapshot, never written to the tracker, and
// saving it is the only write a filter change makes.

import { useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AppConfig } from '../../../shared/config';
import { withHostFilter, type AffectedHostFilter } from '../../../shared/affectedHostFilter';
import { CONFIG_QUERY_KEY, useConfig, useSaveConfig } from '../settings/api';

/**
 * Writes one workspace's filter into the config cache at once, then saves it.
 * A config refetch in flight is cancelled first (as writeRememberedSort, VERM-218),
 * so a read from before the save cannot put the previous filter back.
 */
export async function writeHostFilter(
  qc: QueryClient,
  workspaceId: string,
  filter: AffectedHostFilter | null,
  save: (entry: { setting: 'runwayHostFilters'; workspaceId: string; value: AffectedHostFilter | null }) => void,
): Promise<void> {
  const write = () =>
    qc.setQueryData<AppConfig>(CONFIG_QUERY_KEY, (cur) =>
      (cur ? { ...cur, runwayHostFilters: withHostFilter(cur.runwayHostFilters ?? {}, workspaceId, filter) } : cur));
  // On screen at once, so the checkbox answers the click; again after the
  // cancel, in case a refetch landed in between.
  write();
  await qc.cancelQueries({ queryKey: CONFIG_QUERY_KEY });
  write();
  save({ setting: 'runwayHostFilters', workspaceId, value: filter });
}

export function useRememberedHostFilter(workspaceId: string) {
  const config = useConfig();
  const saveConfig = useSaveConfig();
  const queryClient = useQueryClient();
  // The selection just made, shown in the same event as the click; the config
  // cache notifies a tick later. Cleared once its save settles, when the cache
  // holds what was saved (or, after a failure, what is on disk).
  const [pending, setPending] = useState<{ workspaceId: string; filter: AffectedHostFilter | null } | null>(null);
  const fromConfig: AffectedHostFilter | null = (workspaceId && config.data?.runwayHostFilters?.[workspaceId]) || null;
  const saved = pending && pending.workspaceId === workspaceId ? pending.filter : fromConfig;

  /** Saves this workspace's filter, or All hosts with null. */
  function save(filter: AffectedHostFilter | null) {
    if (!workspaceId || !config.data) return;
    const mine = { workspaceId, filter };
    setPending(mine);
    void writeHostFilter(queryClient, workspaceId, filter, (entry) =>
      saveConfig.mutate({ patch: {}, entries: [entry] }, { onSettled: () => setPending((cur) => (cur === mine ? null : cur)) }));
  }

  return { saved, save, ready: Boolean(config.data) };
}
