import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@vibe/core';
import type { SettingsDamage, SettingsRecoveryAction } from '../../../shared/settingsRecovery';
import { useTimerStore } from '../../stores/timer';
import { useToastStore } from '../../stores/toast';
import { SETTINGS_DAMAGE_QUERY_KEY } from './api';
import styles from './SettingsDamageBanner.module.css';

/**
 * The settings file cannot be read (VERM-166). Shown above whichever view is
 * open until the user chooses; nothing is saved or replaced before that.
 */
export function SettingsDamageBanner({ damage, onRecovered }: { damage: SettingsDamage; onRecovered: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<SettingsRecoveryAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Defaults have no connection, so they replace the main view under a timer.
  const timerRunning = useTimerStore((s) => s.timer !== null);

  useEffect(() => { if (timerRunning) setConfirming(false); }, [timerRunning]);

  async function run(action: SettingsRecoveryAction) {
    setBusy(action);
    setError(null);
    try {
      const r = await window.vermilian.recoverSettings(action, action === 'defaults' && confirming);
      if (!r.ok) {
        setError(r.message);
        await queryClient.invalidateQueries({ queryKey: SETTINGS_DAMAGE_QUERY_KEY });
        return;
      }
      setConfirming(false);
      await queryClient.invalidateQueries();
      const done = { retry: 'Settings read again.', restore: 'Last good settings restored.', defaults: 'Started with default settings.' }[action];
      useToastStore.getState().show('positive', r.kept ? `${done} The damaged file was kept as ${r.kept}` : done, 12_000);
      onRecovered();
    } catch {
      setError('The action failed unexpectedly. Nothing else was changed.');
    } finally {
      setBusy(null);
    }
  }

  const { backup } = damage;
  return (
    <div className={styles.banner} role="alert" data-testid="settings-damage">
      <strong>Vermilian cannot read its settings file</strong>
      <div data-testid="settings-damage-file" className={styles.path}>{damage.file}</div>
      <div data-testid="settings-damage-reason">
        Reason: {damage.reason}. The file has not been changed, and no settings changes are saved until you choose an action.
      </div>
      <div data-testid="settings-damage-in-use">
        {damage.usingLoaded
          ? 'For now, Vermilian is using the settings it read earlier in this session.'
          : 'For now, Vermilian is showing default settings. Your own settings have not been loaded.'}
      </div>
      <div data-testid="settings-damage-backup">
        {backup.available
          ? `Last good copy: ${new Date(backup.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })}.`
          : `The last good settings cannot be restored: ${backup.reason}.`}
      </div>
      {error && <div data-testid="settings-damage-error" className={styles.error}>{error}</div>}

      {confirming ? (
        <div className={styles.confirm} data-testid="settings-defaults-confirm">
          <span>
            Start with default settings? You will have to enter your connection and preferences again. The damaged
            file{backup.available ? ' and the last good copy are' : ' is'} kept. Saved credentials are not deleted.
          </span>
          <Button size="small" kind="tertiary" onClick={() => setConfirming(false)} disabled={busy !== null} data-testid="settings-defaults-cancel">
            Cancel
          </Button>
          <Button size="small" color="negative" onClick={() => void run('defaults')} loading={busy === 'defaults'} data-testid="settings-defaults-confirm-btn">
            Yes, start with defaults
          </Button>
        </div>
      ) : (
        <div className={styles.actions}>
          <Button size="small" onClick={() => void run('retry')} loading={busy === 'retry'} disabled={busy !== null} data-testid="settings-retry">
            Try again
          </Button>
          <Button size="small" kind="secondary" onClick={() => void run('restore')} loading={busy === 'restore'} disabled={busy !== null || !backup.available} data-testid="settings-restore">
            Restore last good settings
          </Button>
          <Button size="small" kind="tertiary" onClick={() => setConfirming(true)} disabled={busy !== null || timerRunning} data-testid="settings-defaults">
            Start with defaults
          </Button>
          {timerRunning && <span>Stop the timer before starting with defaults.</span>}
        </div>
      )}
    </div>
  );
}
