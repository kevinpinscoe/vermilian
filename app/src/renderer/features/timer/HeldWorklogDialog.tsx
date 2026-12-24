import React, { useState } from 'react';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader, TextField } from '@vibe/core';
import type { HeldWorklog, HeldWorklogAction, UncertainWorklog } from '../../../shared/ipc';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './UncertainWorklogDialog.module.css';
import { worklogRefusalText } from '../../../shared/worklogRefusal';

// VERM-207: time YouTrack definitively refused, so nothing was logged. It is
// held until the user decides, and never sent again on its own. Discarding it
// takes a second, explicit confirmation.
const TICKET_ID = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

type Busy = HeldWorklogAction['type'] | null;

export function HeldWorklogDialog({
  entry,
  onDone,
  onHeld,
  onUncertain,
}: {
  entry: HeldWorklog;
  /** The held time is settled (or kept for the next start): stop showing it. */
  onDone: (id: string) => void;
  /** Still held, with a new reason. */
  onHeld: (entry: HeldWorklog) => void;
  /** A new submission's answer was lost: it is now a "Was this time logged?" question. */
  onUncertain: (id: string, entry: UncertainWorklog) => void;
}) {
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState(entry.issueReadableId);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const targetId = target.trim().toUpperCase();
  const targetValid = TICKET_ID.test(targetId);
  const started = new Date(entry.startedAt).toLocaleString();

  const why =
    entry.reason === 'time-tracking-off'
      ? worklogRefusalText(entry)
      : entry.cause === 'unauthorized'
      ? `YouTrack did not accept Vermilian's credential or its permission to log this time (${entry.error}), so nothing was logged. Fix the credential in Settings: Vermilian checks it before sending this time again.`
      : `YouTrack refused this time (${entry.error}), so nothing was logged. The ticket may have been deleted or be hidden from you, or time tracking may be off for its project.`;

  async function act(action: HeldWorklogAction) {
    setBusy(action.type);
    setError(null);
    const r = await window.vermilian.timerResolveHeld(entry.id, action);
    setBusy(null);
    if (r.status === 'held') {
      onHeld(r.entry);
      setError(r.error);
      return;
    }
    if (r.status === 'uncertain') {
      onUncertain(entry.id, r.entry);
      return;
    }
    if (r.status === 'error') {
      setError(r.error);
      return;
    }
    onDone(entry.id);
  }

  function log() {
    if (!targetValid) {
      setError(`'${target.trim()}' is not a ticket ID such as ${entry.issueReadableId}.`);
      return;
    }
    void act(targetId === entry.issueReadableId.toUpperCase() ? { type: 'log' } : { type: 'log', issueId: targetId });
  }

  return (
    <Modal
      id="held-worklog-modal"
      data-testid="held-worklog-modal"
      show
      onClose={() => { if (!busy) void act({ type: 'keep' }); }}
      size="medium"
    >
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title="Time not logged" />
        <ModalContent>
          <p data-testid="held-worklog-text">
            <strong>{entry.minutes} min</strong> on <strong>{entry.issueReadableId}</strong> {entry.summary}
          </p>
          <p data-testid="held-worklog-why" data-cause={entry.cause}>
            {why} Vermilian keeps the time (started {started}) and will not send it again on its own.
          </p>
          {error && (
            <AttentionBox
              className={modalLayout.attention}
              type="negative"
              title="Not logged"
              text={error}
              data-testid="held-worklog-error"
            />
          )}
          {confirmDiscard ? (
            <>
              <AttentionBox
                className={modalLayout.attention}
                type="warning"
                title={`Discard ${entry.minutes} min?`}
                text={`The ${entry.minutes} min on ${entry.issueReadableId} will not be logged anywhere, and Vermilian cannot get it back.`}
                data-testid="held-worklog-discard-warning"
              />
              <div className={styles.actions}>
                <Button
                  data-testid="held-worklog-discard-confirm"
                  kind="primary"
                  color="negative"
                  loading={busy === 'discard'}
                  disabled={busy !== null}
                  onClick={() => void act({ type: 'discard', confirmed: true })}
                >
                  Discard {entry.minutes} min
                </Button>
                <Button
                  data-testid="held-worklog-discard-cancel"
                  kind="tertiary"
                  disabled={busy !== null}
                  onClick={() => setConfirmDiscard(false)}
                >
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <>
              <label htmlFor="held-worklog-target">Log to ticket</label>
              <TextField
                id="held-worklog-target"
                data-testid="held-worklog-target"
                value={target}
                onChange={(v) => setTarget(v)}
                disabled={busy !== null}
              />
              <div className={styles.actions}>
                <Button
                  data-testid="held-worklog-log"
                  kind="primary"
                  loading={busy === 'log'}
                  disabled={busy !== null}
                  onClick={log}
                >
                  Log {entry.minutes} min to {targetValid ? targetId : 'ticket'}
                </Button>
                <Button
                  data-testid="held-worklog-already-logged"
                  kind="secondary"
                  loading={busy === 'already-logged'}
                  disabled={busy !== null}
                  onClick={() => void act({ type: 'already-logged' })}
                >
                  It is already logged
                </Button>
                <Button
                  data-testid="held-worklog-keep"
                  kind="tertiary"
                  disabled={busy !== null}
                  onClick={() => void act({ type: 'keep' })}
                >
                  Keep holding
                </Button>
                <Button
                  data-testid="held-worklog-discard"
                  kind="tertiary"
                  color="negative"
                  disabled={busy !== null}
                  onClick={() => { setError(null); setConfirmDiscard(true); }}
                >
                  Discard…
                </Button>
              </div>
            </>
          )}
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
