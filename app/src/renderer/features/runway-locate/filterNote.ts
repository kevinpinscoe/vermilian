// Find on Runways (VERM-281): whether the Runway's Affected host filter hides
// a result there. From what is already on this computer only: the saved
// filter in the config and the ticket read already cached for that Runway.
// Nothing is read for it, and the filter is never changed.

import { hostFilterVerdict, isAllHosts, type AffectedHostFilter } from '../../../shared/affectedHostFilter';
import type { RunwayTicketsResult } from '../../../shared/runwayTicket';

export function filterNote(
  workspaceTracker: 'youtrack' | 'jira',
  saved: AffectedHostFilter | null | undefined,
  itemId: string,
  cached: readonly (RunwayTicketsResult | undefined)[],
): string | null {
  if (workspaceTracker !== 'youtrack' || !saved || isAllHosts(saved)) return null;
  for (const read of cached) {
    if (!read?.ok) continue;
    const t = read.tickets.find((x) => x.itemId === itemId);
    if (!t) continue;
    const verdict = hostFilterVerdict(t.state === 'resolved' ? (t.affectedHost ?? null) : null, saved);
    if (verdict === 'shown') return null;
    return verdict === 'hidden'
      ? 'Hidden there by the Affected host filter.'
      : 'Hidden there by the Affected host filter: its Affected host is unavailable or not read yet.';
  }
  return 'An Affected host filter is set on that Runway; the row is hidden there unless its host is selected.';
}
