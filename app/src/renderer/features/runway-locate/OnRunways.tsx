// On Runways (VERM-281): the detail panels' list of every Runway on this
// computer holding the ticket shown, by its keys and (YouTrack) its internal
// ID. Read from local data only, when the panel opens.

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RunwayLocateTicket } from '../../../shared/runwayLocate';
import { RunwayLocations } from './RunwayLocations';
import styles from './RunwayLocate.module.css';

export const RUNWAY_LOCATE_QUERY_KEY = (ticket: RunwayLocateTicket) => ['runway-locate', ticket.tracker, ...ticket.keys, ticket.entityId] as const;

export function OnRunways({ ticket }: { ticket: RunwayLocateTicket }) {
  const located = useQuery({
    queryKey: RUNWAY_LOCATE_QUERY_KEY(ticket),
    queryFn: () => window.vermilian.runwayLocate({ ticket }),
    // A Runway edit in this window shows on the next open; it is never a tracker read.
    staleTime: 0,
  });
  return (
    <div className={styles.section} data-testid="detail-on-runways">
      <p className={styles.sectionTitle}>On Runways</p>
      {located.isLoading && <span className={styles.note}>Checking the Runways on this computer…</span>}
      {located.data && !located.data.ok && (
        <span className={styles.error} data-testid="detail-on-runways-error">{located.data.message}</span>
      )}
      {located.error && <span className={styles.error} data-testid="detail-on-runways-error">{String(located.error)}</span>}
      {located.data?.ok && <RunwayLocations result={located.data} testIdPrefix="detail-on-runways" />}
    </div>
  );
}
