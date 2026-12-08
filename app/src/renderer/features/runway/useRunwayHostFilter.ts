// The Runway view's Affected host filter state (VERM-228): the workspace's
// saved selection, the options from the pinned field's values on the
// workspace's projects (and on the Runway's own tickets' projects), and the
// rows it leaves. YouTrack only; a Jira workspace has no filter, and its
// saved selection, if any, is never applied.

import { useEffect, useMemo } from 'react';
import type { AffectedHostCell, AffectedHostField } from '../../../shared/affectedHost';
import {
  applyHostFilter,
  hostFilterOptions,
  isAllHosts,
  refreshSelectedNames,
  type AffectedHostFilter,
  type HostOption,
} from '../../../shared/affectedHostFilter';
import type { TrackerKind } from '../../../shared/tracker';
import { issueProjects } from '../project-fields/ProjectFieldValuesContext';
import { useProjectFieldValues } from '../project-fields/useProjectFieldValues';
import { useRememberedHostFilter } from './rememberedHostFilter';
import { runwayAffectedHostCell, type RunwayRow } from './rows';

export interface RunwayHostFilterState {
  /** Whether the control is shown at all (YouTrack only). */
  available: boolean;
  /** The saved selection; null for All hosts. */
  saved: AffectedHostFilter | null;
  /** The selection applied to the rows; null when none is (All hosts, Jira, or no pinned field). */
  applied: AffectedHostFilter | null;
  /** Why the control cannot be used now; null when it can. */
  unavailable: string | null;
  options: HostOption[];
  loading: boolean;
  readErrors: string[];
  visible: RunwayRow[];
  shownTickets: number;
  totalTickets: number;
  hiddenUnknown: number;
  save(filter: AffectedHostFilter | null): void;
}

const READING = 'Reading the Runway’s tickets…';

export function useRunwayHostFilter(
  workspaceId: string,
  tracker: TrackerKind,
  rows: RunwayRow[],
  field: AffectedHostField | undefined,
  workspaceProjects: readonly string[],
): RunwayHostFilterState {
  const youtrack = tracker === 'youtrack';
  const remembered = useRememberedHostFilter(workspaceId);
  const saved = youtrack ? remembered.saved : null;

  const cellOf = useMemo(
    () => (row: RunwayRow): AffectedHostCell | null => (row.kind === 'ticket' ? runwayAffectedHostCell(row, tracker) : null),
    [tracker],
  );
  const projects = useMemo(() => {
    if (!youtrack) return [];
    const issues = rows.flatMap((r) => (r.kind === 'ticket' && r.issue ? [r.issue] : []));
    return [...new Set([...workspaceProjects, ...issueProjects(issues)])];
  }, [youtrack, rows, workspaceProjects]);
  const values = useProjectFieldValues(youtrack ? workspaceId : '', projects);

  const pin = field?.state === 'pinned' ? field.pin : null;
  const options = useMemo(
    () => (pin
      ? hostFilterOptions(pin.prototypeId, projects.map((p) => values.byProject.get(p)), rows.map(cellOf), saved?.hosts ?? [])
      : []),
    [pin, projects, values.byProject, rows, cellOf, saved],
  );

  // A value renamed on the tracker keeps its ID: the saved name follows it.
  const { save } = remembered;
  useEffect(() => {
    if (!pin || !saved) return;
    const refreshed = refreshSelectedNames(saved, options);
    if (refreshed !== saved) save(refreshed);
  }, [pin, saved, options, save]);

  // While the tickets are being read the saved selection already applies, so
  // the list never flashes every ticket first; with no pinned field it does not.
  const applied = youtrack && !isAllHosts(saved) && field?.state !== 'unavailable' ? saved : null;
  const result = useMemo(() => applyHostFilter(rows, cellOf, applied), [rows, cellOf, applied]);

  return {
    available: youtrack,
    saved,
    applied,
    unavailable: !youtrack ? 'Jira workspaces have no Affected host field.' : field === undefined ? READING : field.state === 'unavailable' ? field.reason : null,
    options,
    loading: values.loading,
    readErrors: [...values.errors.keys()],
    visible: result.visible,
    shownTickets: result.shownTickets,
    totalTickets: rows.filter((r) => r.kind === 'ticket').length,
    hiddenUnknown: result.hiddenUnknown,
    save: remembered.save,
  };
}
