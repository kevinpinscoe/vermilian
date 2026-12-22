import React, { useEffect, useState } from 'react';
import { Loader } from '@vibe/core';
import { useConfig, useCredentialStatus, useMigrationRestoreState, useMoveRecovery, useSettingsDamage } from './features/settings/api';
import { MigrationRestoreBanner } from './features/settings/MigrationRestoreBanner';
import { MoveRecoveryBanner } from './features/settings/MoveRecoveryBanner';
import { SettingsDamageBanner } from './features/settings/SettingsDamageBanner';
import { SettingsView } from './features/settings/SettingsView';
import { AppShell } from './AppShell';
import { UnsavedQuitGuard } from './features/quit/UnsavedQuitGuard';
import { useThemeStore } from './stores/theme';
import styles from './App.module.css';

export function App() {
  const { data: configData, isLoading: configLoading } = useConfig();
  const { data: credData, isLoading: credLoading } = useCredentialStatus();
  const initTheme = useThemeStore((s) => s.init);
  const [showSettings, setShowSettings] = useState(false);
  const { data: damage, isLoading: damageLoading } = useSettingsDamage();
  const { data: moveRecovery } = useMoveRecovery();
  const { data: migrationRestore } = useMigrationRestoreState();
  // A form opened on the defaults must not outlive the recovery (VERM-166).
  const [recoveries, setRecoveries] = useState(0);

  useEffect(() => {
    if (configData) initTheme(configData.theme);
  }, [configData, initTheme]);

  if (configLoading || credLoading || damageLoading) {
    return (
      <div className={styles.center}>
        <Loader size={40} />
      </div>
    );
  }

  // The quit guard sits beside whichever view is showing (VERM-123).

  const connected =
    Boolean(configData?.youtrackUrl) && Boolean(credData?.hasYouTrackToken);

  // The wrapper is always there, so the banner never remounts the view under it.
  return (
    <div className={styles.shell}>
      {damage && <SettingsDamageBanner damage={damage} onRecovered={() => setRecoveries((n) => n + 1)} />}
      {moveRecovery && <MoveRecoveryBanner status={moveRecovery} />}
      {migrationRestore && <MigrationRestoreBanner status={migrationRestore} />}
      <div className={styles.view}>
        {!connected || showSettings ? (
          <SettingsView
            key={recoveries}
            canCancel={connected}
            settingsUnreadable={Boolean(damage)}
            onClose={() => setShowSettings(false)}
          />
        ) : (
          <AppShell onOpenSettings={() => setShowSettings(true)} />
        )}
      </div>
      <UnsavedQuitGuard />
    </div>
  );
}
