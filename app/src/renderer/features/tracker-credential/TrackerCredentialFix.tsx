import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Text } from '@vibe/core';
import { credentialFixAdvice, type CredentialStatusLookup } from '../../../shared/jiraConnection';
import { credentialRefSaveErrorQueryKey, credentialRefStatusQueryKey, WRITE_FAILURES } from '../jira-board/JiraReconnect';
import { WorkspaceTrackerCredentialModal } from '../workspace-nav/WorkspaceTrackerCredentialModal';
import { ACTIVE_WORKSPACE_QUERY_KEY, WORKSPACE_CONFIG_QUERY_KEY } from '../workspace-nav/api';
import styles from './TrackerCredentialFix.module.css';

interface TrackerCredentialFixProps {
  tracker: 'YouTrack';
  /** The active workspace's reference for this tracker, or null when it names none. */
  credentialRef: string | null;
  /** Why the read failed, as the main process said it: names the reference at most. */
  message: string;
  onRetry: () => void;
  onOpenSettings?: () => void;
  /**
   * The workspace whose reference is missing (VERM-233 review): offers its
   * editor, where the reference it uses is chosen. Omitted for any other failure.
   */
  bindWorkspaceId?: string | null;
  /**
   * The reference belongs on this computer to another tracker or service
   * (VERM-233 review): it was not resolved, and a token is never stored for it
   * here. Only choosing another reference is offered.
   */
  bindingRefused?: boolean;
}

/**
 * What to do about a workspace credential that does not resolve here
 * (VERM-233): names the reference (never its value), says where it reads its
 * token on this host, and offers to store a token only when nothing outranks a
 * stored one. The same rules as Jira's reconnect state (credentialFixAdvice).
 */
export function TrackerCredentialFix({ tracker, credentialRef, message, onRetry, onOpenSettings, bindWorkspaceId = null, bindingRefused = false }: TrackerCredentialFixProps) {
  const [binding, setBinding] = useState(false);
  const statusQuery = useQuery({
    queryKey: credentialRefStatusQueryKey(credentialRef ?? ''),
    queryFn: () => window.vermilian.getCredentialRefStatus(credentialRef ?? ''),
    enabled: !!credentialRef,
    retry: false,
  });
  const lookup: CredentialStatusLookup = statusQuery.isPending
    ? { state: 'loading' }
    : statusQuery.data?.ok
      ? { state: 'ready', status: statusQuery.data.status }
      : { state: 'error', message: statusQuery.data && !statusQuery.data.ok ? statusQuery.data.message : 'The status could not be read.' };
  const status = lookup.state === 'ready' ? lookup.status : null;
  const advice = bindingRefused
    ? { canEnterToken: false, statusUnavailable: false, text: `"${credentialRef ?? ''}" is not used for this workspace's ${tracker} server. Choose a reference for this server; nothing was resolved or sent.` }
    : credentialFixAdvice(lookup, credentialRef, tracker);
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const queryClient = useQueryClient();
  // In the query cache under a local key, so a save (which moves the tracker
  // context and resets tracker reads) does not lose the reason (VERM-248).
  const saveErrorKey = credentialRefSaveErrorQueryKey(credentialRef ?? '');
  const saveError = useQuery<string | null>({
    queryKey: saveErrorKey,
    queryFn: () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  }).data;
  const setSaveError = (m: string | null) => queryClient.setQueryData(saveErrorKey, m);

  async function save() {
    if (!credentialRef || !token.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      const r = await window.vermilian.saveCredentialRefSecret(credentialRef, token);
      if (r.ok) {
        setToken('');
        void statusQuery.refetch();
        onRetry();
      } else {
        setSaveError(WRITE_FAILURES[r.reason]);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.fix} data-testid="tracker-reconnect" data-status={lookup.state}>
      <div className={styles.detail} data-testid="tracker-reconnect-message">{message}</div>
      {credentialRef && (
        <Text type="text2">
          Credential reference: <code data-testid="tracker-reconnect-ref">{credentialRef}</code>
        </Text>
      )}
      <Text type="text2" data-testid="tracker-reconnect-advice">{advice.text}</Text>
      {advice.canEnterToken && (
        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={`New ${tracker} token`}
            aria-label={`New ${tracker} token`}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            data-testid="tracker-reconnect-token"
            className={styles.input}
          />
          <Button type="submit" size="small" disabled={!token.trim()} loading={saving} data-testid="tracker-reconnect-save">
            Save and reconnect
          </Button>
        </form>
      )}
      {saveError && <div className={styles.error} role="alert" data-testid="tracker-reconnect-save-error">{saveError}</div>}
      <div className={styles.form}>
        {advice.statusUnavailable && (
          <Button kind="secondary" size="small" onClick={() => void statusQuery.refetch()} data-testid="tracker-reconnect-status-retry">
            Check again
          </Button>
        )}
        {bindWorkspaceId && (
          <Button size="small" kind={credentialRef ? 'secondary' : 'primary'} onClick={() => setBinding(true)} data-testid="tracker-reconnect-bind">
            {credentialRef ? 'Choose another reference…' : 'Choose a credential reference…'}
          </Button>
        )}
        {onOpenSettings && !bindingRefused && (
          // The reference's own source is repaired in Settings: an explicitly
          // chosen legacy reference (its Settings credential, never as a
          // fallback) or one read from OpenBao (VERM-233 review).
          status?.credentialRef === credentialRef && (status?.legacy || status?.selected === 'openbao')
          || (!credentialRef && !bindWorkspaceId)
        ) && (
          <Button size="small" onClick={onOpenSettings} data-testid="tracker-reconnect-open-settings">Open Settings</Button>
        )}
        <Button kind="secondary" size="small" onClick={onRetry} data-testid="tracker-reconnect-retry">Try again</Button>
      </div>
      {binding && bindWorkspaceId && (
        <WorkspaceTrackerCredentialModal
          workspaceId={bindWorkspaceId}
          onClose={() => setBinding(false)}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY });
            void queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
            onRetry();
          }}
        />
      )}
    </div>
  );
}
