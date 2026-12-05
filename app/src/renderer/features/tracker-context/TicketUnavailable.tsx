// A ticket detail panel's state when its ticket could not be read (VERM-204),
// for YouTrack and Jira alike: the classified reason, what the tracker said,
// and the four actions.
//
//   Retry                    a fresh tracker request (never the cached failure).
//   Open in tracker          the ticket in YouTrack or Jira, in the browser.
//   Keep                     closes the panel; nothing is changed.
//   Remove local reference   only for a saved Runway row: after a confirmation
//                            naming this computer's local SQLite database, the
//                            row is removed there. Nothing is sent to the tracker.
//                            The confirmation is bound to one reference (workspace,
//                            tracker, Runway row, tracker context); if any of them
//                            changes, it closes and authorizes nothing.

import { useState } from 'react';
import { Button, Text } from '@vibe/core';
import type { TicketReadFailure } from '../../../shared/ticketAvailability';
import { removeLocalReferenceText, sameRemovalBinding, unavailableView, type RemovalBinding } from './unavailable';
import styles from './TicketUnavailable.module.css';

export interface TicketUnavailableProps {
  failure: TicketReadFailure;
  ticketKey: string;
  trackerName: 'YouTrack' | 'Jira';
  retrying: boolean;
  onRetry: () => void;
  onOpenInTracker: () => void;
  onKeep: () => void;
  /**
   * Present only when the ticket is a saved Runway row: the reference it is,
   * and the removal, which is given the binding the confirmation was opened
   * for. Resolves true once removed.
   */
  removal: { binding: RemovalBinding; remove: (binding: RemovalBinding) => Promise<boolean> } | null;
}

export function TicketUnavailable(props: TicketUnavailableProps) {
  const { failure, ticketKey, trackerName, retrying, onRetry, onOpenInTracker, onKeep, removal } = props;
  const view = unavailableView(failure);
  // The reference the open confirmation is for. It shows only while that is
  // still the panel's reference; a change closes it without removing anything.
  const [confirmingFor, setConfirmingFor] = useState<RemovalBinding | null>(null);
  const confirming = removal !== null && sameRemovalBinding(confirmingFor, removal.binding);
  // A confirmation whose reference changed is cancelled, not hidden: if the
  // workspace, tracker, saved row or context later returns to what it was,
  // the old confirmation does not come back, and removing needs a new one.
  if (confirmingFor !== null && !confirming) setConfirmingFor(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  async function remove() {
    if (!removal || !confirmingFor || !sameRemovalBinding(confirmingFor, removal.binding)) return;
    setRemoving(true);
    setRemoveError(null);
    const ok = await removal.remove(confirmingFor);
    setRemoving(false);
    setConfirmingFor(null);
    if (!ok) setRemoveError('The local reference could not be removed. Nothing was changed.');
  }

  return (
    <div className={styles.box} role="alert" data-testid="ticket-unavailable" data-state={view.state} data-scope={view.ticketScope ? 'ticket' : 'connection'}>
      <Text type="text1" weight="bold" className={styles.title} data-testid="ticket-unavailable-title">{view.title}</Text>
      <Text type="text2" className={styles.key}>{ticketKey}</Text>
      {view.detail && (
        <Text type="text2" className={styles.detail} data-testid="ticket-unavailable-detail">{view.detail}</Text>
      )}
      <div className={styles.actions}>
        <Button size="small" kind="primary" loading={retrying} disabled={retrying || removing} onClick={onRetry} data-testid="ticket-unavailable-retry">Retry</Button>
        <Button size="small" kind="secondary" onClick={onOpenInTracker} data-testid="ticket-unavailable-open">Open in {trackerName}</Button>
        <Button size="small" kind="tertiary" onClick={onKeep} data-testid="ticket-unavailable-keep">Keep</Button>
        {removal && !confirming && (
          <Button size="small" kind="tertiary" color="negative" disabled={removing} onClick={() => { setConfirmingFor(removal.binding); setRemoveError(null); }} data-testid="ticket-unavailable-remove">
            Remove local reference
          </Button>
        )}
      </div>
      {removal && confirming && (
        <div className={styles.confirm} data-testid="ticket-unavailable-remove-prompt" data-item-id={removal.binding.itemId} data-workspace-id={removal.binding.workspaceId}>
          <Text type="text2">{removeLocalReferenceText(ticketKey, trackerName)}</Text>
          <div className={styles.actions}>
            <Button size="small" kind="primary" color="negative" loading={removing} disabled={removing} onClick={() => void remove()} data-testid="ticket-unavailable-remove-confirm">
              Remove local reference
            </Button>
            <Button size="small" kind="tertiary" disabled={removing} onClick={() => { setConfirmingFor(null); setRemoveError(null); }} data-testid="ticket-unavailable-remove-cancel">
              Cancel
            </Button>
          </div>
        </div>
      )}
      {removeError && <Text type="text2" className={styles.error} data-testid="ticket-unavailable-remove-error">{removeError}</Text>}
    </div>
  );
}
