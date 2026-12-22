import { useEffect } from 'react';
import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AppConfig } from '../../../shared/config';
import type { WorkspaceSettingChange } from '../../../shared/workspaceSettings';

// Shared cache keys — every component that reads or invalidates these queries
// must import from here so there is never a key mismatch.
export const CONFIG_QUERY_KEY = ['config'] as const;
export const CRED_STATUS_QUERY_KEY = ['cred-status'] as const;
export const SETTINGS_DAMAGE_QUERY_KEY = ['settings-damage'] as const;
export const JIRA_PROFILE_QUERY_KEY = ['jira-profile'] as const;
export const OPENBAO_STATE_QUERY_KEY = ['openbao-state'] as const;
export const MOVE_RECOVERY_QUERY_KEY = ['move-recovery'] as const;
export const MIGRATION_RESTORE_QUERY_KEY = ['migration-restore'] as const;

export function useConfig() {
  return useQuery({
    queryKey: CONFIG_QUERY_KEY,
    queryFn: () => window.vermilian.getConfig(),
  });
}

/** The settings file's damage, or null; follows damage found mid-session (VERM-166). */
export function useSettingsDamage() {
  const qc = useQueryClient();
  useEffect(() => {
    window.vermilian.onSettingsDamageChanged(() => {
      void qc.invalidateQueries({ queryKey: SETTINGS_DAMAGE_QUERY_KEY });
    });
  }, [qc]);
  return useQuery({
    queryKey: SETTINGS_DAMAGE_QUERY_KEY,
    queryFn: () => window.vermilian.getSettingsDamage(),
  });
}

/** A restore to before migration that is waiting, or what the last one did (VERM-253). */
export function useMigrationRestoreState() {
  return useQuery({
    queryKey: MIGRATION_RESTORE_QUERY_KEY,
    queryFn: () => window.vermilian.getMigrationRestoreState(),
  });
}

/** An interrupted move of workspaces to this computer, as startup found it (VERM-252). */
export function useMoveRecovery() {
  return useQuery({
    queryKey: MOVE_RECOVERY_QUERY_KEY,
    queryFn: () => window.vermilian.getWorkspaceMoveRecovery(),
  });
}

export function useCredentialStatus() {
  return useQuery({
    queryKey: CRED_STATUS_QUERY_KEY,
    queryFn: () => window.vermilian.credentialStatus(),
  });
}

// The shared Jira profile from YouTrack; null when none is saved or YouTrack is
// not reachable.
export function useJiraProfile(enabled = true) {
  return useQuery({
    queryKey: JIRA_PROFILE_QUERY_KEY,
    queryFn: () => window.vermilian.getJiraProfile(),
    enabled,
  });
}

export const SAVE_CONFIG_MUTATION_KEY = ['saveConfig'] as const;

type SaveConfigVars = { patch: Partial<AppConfig>; entries?: WorkspaceSettingChange[] };

/**
 * The config save, as mutation options over a given client (VERM-218).
 *
 * The cache is refetched only when the last of overlapping saves settles. An
 * earlier save's refetch would read app-config.json before a later save is
 * written, and put the older value back over the later one's optimistic cache
 * entry (a remembered sort, for one). Settled, not only succeeded: a failed
 * save also re-reads what is really on disk.
 */
export function saveConfigMutationOptions(
  qc: QueryClient,
  save: (patch: Partial<AppConfig>, entries?: WorkspaceSettingChange[]) => Promise<unknown> =
    (patch, entries) => window.vermilian.saveConfig(patch, entries),
) {
  return {
    mutationKey: SAVE_CONFIG_MUTATION_KEY,
    mutationFn: ({ patch, entries }: SaveConfigVars) => save(patch, entries),
    onSettled: () => {
      // This save still counts as mutating while its own callbacks run.
      if (qc.isMutating({ mutationKey: SAVE_CONFIG_MUTATION_KEY }) <= 1) {
        void qc.invalidateQueries({ queryKey: CONFIG_QUERY_KEY });
      }
    },
  };
}

export function useSaveConfig() {
  const qc = useQueryClient();
  return useMutation(saveConfigMutationOptions(qc));
}
