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

import { useState } from 'react';
import { Button, Text } from '@vibe/core';
import type { TicketReadFailure } from '../../../shared/ticketAvailability';
import { removeLocalReferenceText, unavailableView } from './unavailable';
import styles from './TicketUnavailable.module.css';

export interface TicketUnavailableProps {
  failure: TicketReadFailure;
  ticketKey: string;
  trackerName: 'YouTrack' | 'Jira';
  retrying: boolean;
  onRetry: () => void;
  onOpenInTracker: () => void;
  onKeep: () => void;
  /** Present only when the ticket is a saved Runway row. Resolves true once removed. */
  onRemoveLocalReference: (() => Promise<boolean>) | null;
}

export function TicketUnavailable(props: TicketUnavailableProps) {
  const { failure, ticketKey, trackerName, retrying, onRetry, onOpenInTracker, onKeep, onRemoveLocalReference } = props;
  const view = unavailableView(failure);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  async function remove() {
    if (!onRemoveLocalReference) return;
    setRemoving(true);
    setRemoveError(null);
    const ok = await onRemoveLocalReference();
    setRemoving(false);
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
        {onRemoveLocalReference && !confirming && (
          <Button size="small" kind="tertiary" color="negative" disabled={removing} onClick={() => setConfirming(true)} data-testid="ticket-unavailable-remove">
            Remove local reference
          </Button>
        )}
      </div>
      {onRemoveLocalReference && confirming && (
        <div className={styles.confirm} data-testid="ticket-unavailable-remove-prompt">
          <Text type="text2">{removeLocalReferenceText(ticketKey, trackerName)}</Text>
          <div className={styles.actions}>
            <Button size="small" kind="primary" color="negative" loading={removing} disabled={removing} onClick={() => void remove()} data-testid="ticket-unavailable-remove-confirm">
              Remove local reference
            </Button>
            <Button size="small" kind="tertiary" disabled={removing} onClick={() => { setConfirming(false); setRemoveError(null); }} data-testid="ticket-unavailable-remove-cancel">
              Cancel
            </Button>
          </div>
        </div>
      )}
      {removeError && <Text type="text2" className={styles.error} data-testid="ticket-unavailable-remove-error">{removeError}</Text>}
    </div>
  );
}
