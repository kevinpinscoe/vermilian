import React from 'react';
import { Button } from '@vibe/core';
import { useQueryClient } from '@tanstack/react-query';
import { restoreOutcomeTitle, type MigrationRestoreState } from '../../../shared/migrationRestore';
import { MIGRATION_RESTORE_QUERY_KEY } from './api';
import styles from './SettingsDamageBanner.module.css';

/**
 * Restore to before migration (VERM-253): waiting for a restart, or what the
 * last start did. Shown above whichever view is open until it is answered.
 */
export function MigrationRestoreBanner({ status }: { status: MigrationRestoreState }) {
  const qc = useQueryClient();
  if (status.state === 'none') return null;

  async function answer(call: () => Promise<void>) {
    await call();
    await qc.invalidateQueries({ queryKey: MIGRATION_RESTORE_QUERY_KEY });
  }

  if (status.state === 'pending') {
    return (
      <div className={styles.banner} role="status" data-testid="migration-restore" data-state="pending">
        <strong>Restore to before the move is waiting for a restart</strong>
        <div>It runs the next time Vermilian starts. Nothing has been changed yet; changes made until then are kept only with the replaced data.</div>
        <div className={styles.actions}>
          <Button size="small" kind="tertiary" data-testid="migration-restore-cancel" onClick={() => void answer(() => window.vermilian.cancelMigrationRestore())}>
            Cancel the restore
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.banner} role="status" data-testid="migration-restore" data-state="result" data-outcome={status.outcome}>
      <strong>{restoreOutcomeTitle(status.outcome)}</strong>
      <div data-testid="migration-restore-message">{status.message}</div>
      {status.displacedDir && <div data-testid="migration-restore-displaced">The data that was replaced is kept in {status.displacedDir}</div>}
      <div className={styles.actions}>
        <Button size="small" kind="tertiary" data-testid="migration-restore-ok" onClick={() => void answer(() => window.vermilian.dismissMigrationRestoreResult())}>
          OK
        </Button>
      </div>
    </div>
  );
}
