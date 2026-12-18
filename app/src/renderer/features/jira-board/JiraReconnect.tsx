import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Heading, Text } from '@vibe/core';
import type { CredentialRefWriteResult } from '../../../shared/ipc';
import { jiraReconnectAdvice, type CredentialStatusLookup, type WorkspaceJiraFailure } from '../../../shared/jiraConnection';
import styles from './JiraWorkspaceBoard.module.css';

export const credentialRefStatusQueryKey = (credentialRef: string) => ['credential-ref-status', credentialRef] as const;
// Why the last save of a token for a reference failed. Kept in the query cache
// under a local (non-tracker) key, not in component state: a save, even a
// refused one, moves the tracker context, which resets the board's reads and
// remounts this view, and the reason must still be shown (VERM-248).
export const credentialRefSaveErrorQueryKey = (credentialRef: string) => ['credential-ref-save-error', credentialRef] as const;

export const WRITE_FAILURES: Record<Exclude<CredentialRefWriteResult, { ok: true }>['reason'], string> = {
  'invalid-reference': 'The credential reference is not valid.',
  'legacy-reference': 'A legacy credential is replaced in Settings.',
  'invalid-value': 'That does not look like a single token. Paste just the token.',
  'encryption-unavailable': 'Encrypted storage is not available on this host. Configure a command or file source for the reference instead.',
  'write-failed': 'The token could not be saved.',
};

interface JiraReconnectProps {
  workspaceName: string;
  failure: WorkspaceJiraFailure;
  onRetry: () => void;
  onOpenSettings: () => void;
}

/**
 * The reconnect state of a Jira workspace whose token Jira rejected, or whose
 * credential no longer resolves here (VERM-40). It replaces the board, names
 * the credential reference (never its value), says where that reference
 * reads its token on this host, and offers to store a new one when nothing
 * outranks a stored token. The top-bar Settings gear stays reachable.
 */
export function JiraReconnect({ workspaceName, failure, onRetry, onOpenSettings }: JiraReconnectProps) {
  const { credentialRef } = failure;
  // The reference's configuration decides what is offered; until it is known,
  // no token entry (it might read from a command, a file or Settings).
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
  const advice = jiraReconnectAdvice(lookup, credentialRef);
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const queryClient = useQueryClient();
  const saveErrorKey = credentialRefSaveErrorQueryKey(credentialRef ?? '');
  const saveError = useQuery<string | null>({
    queryKey: saveErrorKey,
    queryFn: () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
  }).data;
  const setSaveError = (message: string | null) => queryClient.setQueryData(saveErrorKey, message);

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

  const title = failure.reason === 'unauthorized' ? 'Jira rejected this workspace’s token' : 'This workspace’s Jira token is not available here';
  const why =
    failure.reason === 'unauthorized'
      ? 'It may have been revoked or have expired, or it may belong to another account.'
      : 'Its credential reference did not resolve on this host.';

  return (
    <div className={styles.reconnect} data-testid="jira-reconnect" data-reason={failure.reason} role="alert">
      <Heading type="h3" weight="bold">Reconnect Jira</Heading>
      <Text type="text1" weight="bold">{title}</Text>
      <Text type="text2">
        {why} Nothing from “{workspaceName}” is shown until it reconnects; your other workspaces are unaffected.
      </Text>
      <div className={styles.reconnectDetail} data-testid="jira-reconnect-message">{failure.message}</div>
      {credentialRef && (
        <Text type="text2">
          Credential reference: <code data-testid="jira-reconnect-ref">{credentialRef}</code>
        </Text>
      )}
      <Text type="text2" data-testid="jira-reconnect-advice" data-status={lookup.state}>{advice.text}</Text>
      {advice.canEnterToken && (
        <form
          className={styles.reconnectForm}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="New Jira API token"
            aria-label="New Jira API token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            data-testid="jira-reconnect-token"
            className={styles.reconnectInput}
          />
          <Button type="submit" size="small" disabled={!token.trim()} loading={saving} data-testid="jira-reconnect-save">
            Save and reconnect
          </Button>
        </form>
      )}
      {saveError && <div className={styles.error} role="alert" data-testid="jira-reconnect-save-error">{saveError}</div>}
      <div className={styles.reconnectForm}>
        {advice.statusUnavailable && (
          <Button kind="secondary" size="small" onClick={() => void statusQuery.refetch()} data-testid="jira-reconnect-status-retry">
            Check again
          </Button>
        )}
        {status?.legacy && status.credentialRef === credentialRef && (
          <Button size="small" onClick={onOpenSettings} data-testid="jira-reconnect-open-settings">Open Settings</Button>
        )}
        <Button kind="secondary" size="small" onClick={onRetry} data-testid="jira-reconnect-retry">Try again</Button>
      </div>
    </div>
  );
}
