// Settings kept per workspace in app-config.json (VERM-167): a change names
// one workspace's entry, and the main process applies it to the settings as
// they are then, so a stale copy on screen cannot undo another's.

import type { AppConfig } from './config';
import { sanitiseRunwaySorts, withRunwaySort, type RunwaySort } from './runwaySort';
import { parseHostFilter, withHostFilter, type AffectedHostFilter } from './affectedHostFilter';

export type WorkspaceSettingChange =
  | { setting: 'defaultAssignees'; workspaceId: string; value: string } // '' removes it
  | { setting: 'defaultAssignees'; reset: true } // Settings' Reset: every workspace
  | { setting: 'allTasksSorts' | 'kanbanSorts'; workspaceId: string; value: RunwaySort | null }
  | { setting: 'runwayHostFilters'; workspaceId: string; value: AffectedHostFilter | null }; // null: All hosts

type WorkspaceSettings = Pick<AppConfig, 'defaultAssignees' | 'allTasksSorts' | 'kanbanSorts' | 'runwayHostFilters'>;

/** The saved map with one workspace's value set, or removed when blank. */
export function withDefaultAssignee(
  saved: Readonly<Record<string, string>>,
  workspaceId: string,
  value: string,
): Record<string, string> {
  const next = { ...saved };
  const trimmed = value.trim();
  if (trimmed) next[workspaceId] = trimmed;
  else delete next[workspaceId];
  return next;
}

/** The settings with the changes applied; throws on one that is not valid. */
export function applyWorkspaceSettings(current: WorkspaceSettings, changes: readonly unknown[]): Partial<WorkspaceSettings> {
  const next: Partial<WorkspaceSettings> = {};
  for (const raw of changes) {
    const c = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const invalid = new Error('That workspace setting is not valid, so nothing was saved.');
    if (c.setting === 'defaultAssignees' && c.reset === true) {
      next.defaultAssignees = {};
      continue;
    }
    const id = c.workspaceId;
    if (typeof id !== 'string' || id === '' || id === '__proto__') throw invalid;
    if (c.setting === 'defaultAssignees') {
      if (typeof c.value !== 'string') throw invalid;
      next.defaultAssignees = withDefaultAssignee(next.defaultAssignees ?? current.defaultAssignees, id, c.value);
    } else if (c.setting === 'allTasksSorts' || c.setting === 'kanbanSorts') {
      const sort = c.value === null ? null : sanitiseRunwaySorts({ [id]: c.value })[id];
      if (sort === undefined) throw invalid;
      next[c.setting] = withRunwaySort(next[c.setting] ?? current[c.setting], id, sort);
    } else if (c.setting === 'runwayHostFilters') {
      const filter = parseHostFilter(c.value);
      if (filter === undefined) throw invalid;
      next.runwayHostFilters = withHostFilter(next.runwayHostFilters ?? current.runwayHostFilters ?? {}, id, filter);
    } else {
      throw invalid;
    }
  }
  return next;
}
