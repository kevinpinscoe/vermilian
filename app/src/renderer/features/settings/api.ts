import { useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AppConfig } from '../../../shared/config';
import type { WorkspaceSettingChange } from '../../../shared/workspaceSettings';

// Shared cache keys — every component that reads or invalidates these queries
// must import from here so there is never a key mismatch.
export const CONFIG_QUERY_KEY = ['config'] as const;
export const CRED_STATUS_QUERY_KEY = ['cred-status'] as const;
export const SETTINGS_DAMAGE_QUERY_KEY = ['settings-damage'] as const;
export const JIRA_PROFILE_QUERY_KEY = ['jira-profile'] as const;
export const OPENBAO_STATE_QUERY_KEY = ['openbao-state'] as const;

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

export function useSaveConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ patch, entries }: { patch: Partial<AppConfig>; entries?: WorkspaceSettingChange[] }) =>
      window.vermilian.saveConfig(patch, entries),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
}
