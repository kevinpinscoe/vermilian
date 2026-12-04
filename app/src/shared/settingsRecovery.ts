// An app-config.json that exists but cannot be read (VERM-166). Nothing here
// carries the file's content: only its path, why it failed and the backup's date.

export type SettingsBackup =
  | { available: true; savedAt: number } // epoch milliseconds
  | { available: false; reason: string };

export interface SettingsDamage {
  file: string;
  reason: string;
  /** Whether settings read earlier in this session are still in use. */
  usingLoaded: boolean;
  backup: SettingsBackup;
}

export type SettingsRecoveryAction = 'retry' | 'restore' | 'defaults';

export type SettingsRecoveryResult =
  | { ok: true; kept: string | null } // where the damaged file was kept
  | { ok: false; message: string };
