import React, { useState } from 'react';
import { Button } from '@vibe/core';
import {
  RECOVERY_AFTER_COMMIT,
  RECOVERY_BEFORE_COMMIT,
  type MigrationRecoveryAction,
  type MigrationRecoveryStatus,
} from '../../../shared/machineLocalMigration';
import styles from './SettingsDamageBanner.module.css';

const LABEL: Record<MigrationRecoveryAction, string> = {
  complete: 'Complete the move',
  discard: 'Discard the move',
  leave: 'Leave unresolved',
};

const EXPLAIN: Record<MigrationRecoveryAction, string> = {
  complete: 'Applies only the steps without evidence, verifies the moved workspaces against the migration source, then switches this computer to its own storage.',
  discard: 'Removes the workspaces the move wrote. This computer keeps its old storage.',
  leave: 'Changes nothing. The moved workspaces stay hidden and locked, and this is shown again at the next start.',
};

/**
 * A move of workspaces to this computer was interrupted (VERM-252, ADR-0015
 * D13). Shown above whichever view is open until Kevin decides: nothing is
 * replayed or undone without his choice. A move interrupted after its commit
 * point that verified is only reported.
 */
export function MoveRecoveryBanner({ status }: { status: MigrationRecoveryStatus }) {
  const [busy, setBusy] = useState<MigrationRecoveryAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed || status.state === 'none' || status.state === 'unavailable') return null;

  if (status.state === 'finished') {
    return (
      <div className={styles.banner} role="status" data-testid="move-recovery" data-state="finished" data-operation-id={status.operationId}>
        <strong>Moving workspaces to this computer was finished</strong>
        <div data-testid="move-recovery-message">{status.message}</div>
        <div className={styles.actions}>
          <Button size="small" kind="tertiary" onClick={() => setDismissed(true)} data-testid="move-recovery-ok">
            OK
          </Button>
        </div>
      </div>
    );
  }

  async function decide(action: MigrationRecoveryAction) {
    if (status.state !== 'needs-decision') return;
    setBusy(action);
    setMessage(null);
    try {
      const r = await window.vermilian.decideWorkspaceMoveRecovery(status.operationId, action);
      setMessage(r.message);
      if (!r.ok) return;
      if (action === 'leave') {
        setDismissed(true);
        return;
      }
      // The storage mode may have changed: every view reads again.
      window.location.reload();
    } catch {
      setMessage('The choice could not be carried out. Nothing else was changed.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className={styles.banner}
      role="alert"
      data-testid="move-recovery"
      data-state="needs-decision"
      data-committed={String(status.committed)}
      data-operation-id={status.operationId}
    >
      <strong>Moving workspaces to this computer was interrupted</strong>
      <div data-testid="move-recovery-explanation">{status.committed ? RECOVERY_AFTER_COMMIT : RECOVERY_BEFORE_COMMIT}</div>
      <div data-testid="move-recovery-workspaces">Workspaces being moved: {status.workspaces.join(', ')}</div>
      <ol data-testid="move-recovery-steps">
        {status.steps.map((s) => (
          <li key={s.stepNo} data-testid={`move-recovery-step-${s.stepNo}`} data-applied={String(s.applied)}>
            {s.description}: {s.applied === null ? 'cannot be established' : s.applied ? 'applied' : 'not applied'} ({s.evidence})
          </li>
        ))}
      </ol>
      {status.unfinishedAction && (
        <div data-testid="move-recovery-unfinished">
          An earlier choice to {status.unfinishedAction.kind} the move was interrupted. Choosing it again runs only its steps without evidence.
        </div>
      )}
      {status.problems.length > 0 && <div data-testid="move-recovery-problems">Problems: {status.problems.join('; ')}</div>}
      {message && <div data-testid="move-recovery-result" className={styles.error}>{message}</div>}
      <div className={styles.actions}>
        {(['complete', 'discard', 'leave'] as const).map((action) => (
          <Button
            key={action}
            size="small"
            kind={action === 'leave' ? 'tertiary' : 'secondary'}
            disabled={!status.options[action].offered || (busy !== null && busy !== action)}
            loading={busy === action}
            onClick={() => void decide(action)}
            data-testid={`move-recovery-${action}`}
          >
            {LABEL[action]}
          </Button>
        ))}
      </div>
      <ul>
        {(['complete', 'discard', 'leave'] as const).map((action) => (
          <li key={action} data-testid={`move-recovery-why-${action}`}>
            {LABEL[action]}: {status.options[action].offered ? EXPLAIN[action] : `not available: ${status.options[action].reasons.join('; ')}`}
          </li>
        ))}
      </ul>
    </div>
  );
}
