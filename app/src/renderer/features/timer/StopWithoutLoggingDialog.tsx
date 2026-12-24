import React from 'react';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader } from '@vibe/core';
import type { WorklogRefusalReason } from '../../../shared/ipc';
import { worklogRefusalText } from '../../../shared/worklogRefusal';
import { fmtMs } from '../../stores/timer';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './UncertainWorklogDialog.module.css';

// VERM-290: stop a running timer without logging its time. Shown when the
// user asks for it, and after Stop & log was refused (then it says why). The
// elapsed time stays on screen until the user decides; stopping needs this
// explicit confirmation, and "Keep timer running" changes nothing.
export function StopWithoutLoggingDialog({
  issueReadableId,
  summary,
  elapsedMs,
  refusal,
  busy,
  error,
  onConfirm,
  onKeep,
}: {
  issueReadableId: string;
  summary: string;
  elapsedMs: number;
  /** Set when Stop & log was just refused: why, so the dialog can say so. */
  refusal: { reason?: WorklogRefusalReason; error: string } | null;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onKeep: () => void;
}) {
  const minutes = Math.max(1, Math.round(elapsedMs / 60_000));
  return (
    <Modal
      id="stop-without-logging-modal"
      data-testid="stop-without-logging-modal"
      show
      onClose={() => { if (!busy) onKeep(); }}
      size="medium"
    >
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title={refusal ? 'Time not logged' : 'Stop without logging?'} />
        <ModalContent>
          {refusal && (
            <p data-testid="stop-without-logging-why" data-reason={refusal.reason ?? 'other'}>
              {worklogRefusalText(refusal)}
            </p>
          )}
          <p data-testid="stop-without-logging-elapsed">
            Elapsed: <strong>{fmtMs(elapsedMs)}</strong> (about {minutes} min) on <strong>{issueReadableId}</strong> {summary}
          </p>
          <p>
            Stopping without logging ends the timer and does not send this time to YouTrack. Vermilian does not keep it
            afterwards, so note it now if you need it. Keeping the timer running changes nothing.
          </p>
          {error && (
            <AttentionBox
              className={modalLayout.attention}
              type="negative"
              title="The timer is still running"
              text={error}
              data-testid="stop-without-logging-error"
            />
          )}
          <div className={styles.actions}>
            <Button
              data-testid="stop-without-logging-confirm"
              kind="primary"
              color="negative"
              loading={busy}
              disabled={busy}
              onClick={onConfirm}
            >
              Stop without logging
            </Button>
            <Button data-testid="stop-without-logging-keep" kind="tertiary" disabled={busy} onClick={onKeep}>
              Keep timer running
            </Button>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
