import React, { useState } from 'react';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader } from '@vibe/core';
import type { HeldWorklog, UncertainWorklog, UncertainWorklogAction } from '../../../shared/ipc';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './UncertainWorklogDialog.module.css';

// VERM-168, VERM-206: time Vermilian sent to YouTrack without learning whether
// it was logged (no answer, a timeout, 408, 429 or a 5xx). It is never re-posted on its own: the user checks YouTrack and says.
// "Decide later" keeps it and asks again the next time Vermilian starts.
export function UncertainWorklogDialog({
  entry,
  onDone,
  onHeld,
}: {
  entry: UncertainWorklog;
  onDone: (id: string) => void;
  /** VERM-207: YouTrack refused the new submission, so the time is now held. */
  onHeld: (id: string, entry: HeldWorklog) => void;
}) {
  const [busy, setBusy] = useState<UncertainWorklogAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const why =
    entry.reason === 'no-answer'
      ? 'Vermilian sent this time to YouTrack but got no answer that shows whether it was logged: the connection dropped before YouTrack answered, the request timed out, or YouTrack reported an error after receiving it.'
      : 'Vermilian closed while it was logging this time, before YouTrack confirmed it.';

  async function act(action: UncertainWorklogAction) {
    setBusy(action);
    setError(null);
    const r = await window.vermilian.timerResolveUncertain(entry.id, action);
    setBusy(null);
    if (!('error' in r)) {
      onDone(entry.id);
      return;
    }
    if (r.status === 'held') {
      onHeld(entry.id, r.entry);
      return;
    }
    setError(
      r.status === 'uncertain'
        ? `YouTrack still did not answer (${r.error}). Check the issue's time log before trying again.`
        : r.error,
    );
  }

  return (
    <Modal
      id="uncertain-worklog-modal"
      data-testid="uncertain-worklog-modal"
      show
      onClose={() => { if (!busy) void act('later'); }}
      size="medium"
    >
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title="Was this time logged?" />
        <ModalContent>
          <p data-testid="uncertain-worklog-text">
            <strong>{entry.minutes} min</strong> on <strong>{entry.issueReadableId}</strong> {entry.summary}
          </p>
          <p>
            {why} It may or may not be in YouTrack, so Vermilian will not send it again on its own. Open{' '}
            {entry.issueReadableId} in YouTrack, check its time log, then choose.
          </p>
          {error && (
            <AttentionBox
              className={modalLayout.attention}
              type="negative"
              title="Not logged"
              text={error}
              data-testid="uncertain-worklog-error"
            />
          )}
          <div className={styles.actions}>
            <Button
              data-testid="uncertain-worklog-log"
              kind="primary"
              loading={busy === 'log'}
              disabled={busy !== null}
              onClick={() => void act('log')}
            >
              It is not there: log {entry.minutes} min
            </Button>
            <Button
              data-testid="uncertain-worklog-discard"
              kind="secondary"
              loading={busy === 'discard'}
              disabled={busy !== null}
              onClick={() => void act('discard')}
            >
              It is already logged
            </Button>
            <Button
              data-testid="uncertain-worklog-later"
              kind="tertiary"
              disabled={busy !== null}
              onClick={() => void act('later')}
            >
              Decide later
            </Button>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
