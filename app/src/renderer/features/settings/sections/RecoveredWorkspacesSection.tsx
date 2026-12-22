// Settings → Recovered workspaces (VERM-259, Kevin's D3 of 2026-12-21).
//
// Shown only while a workspace recovered from another computer's state
// database awaits confirmation. For each: its identity, its tracker and server
// or site, whether its credential reference is valid on this computer, and
// any unresolved operation or recovery conflict. Until it is confirmed here,
// nothing is sent to its tracker. Confirming changes no setting and no
// credential: a reference that does not work here is fixed in its own
// section, by you.

import { useState } from 'react';
import { AttentionBox, Button, Checkbox, Heading, Text } from '@vibe/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { recoveredWorkspaceHasProblems, type RecoveredWorkspaceView } from '../../../../shared/workspaceRecovery';
import styles from '../SettingsView.module.css';

export const RECOVERED_WORKSPACES_QUERY_KEY = ['recovered-workspaces'] as const;

const VIA: Record<RecoveredWorkspaceView['via'], string> = {
  startup: 'found at start-up',
  restore: 'restored from a backup',
  salvage: 'salvaged from a damaged database',
};

function RecoveredWorkspace({ w, onConfirmed }: { w: RecoveredWorkspaceView; onConfirmed: () => Promise<void> }) {
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problems = recoveredWorkspaceHasProblems(w);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const r = await window.vermilian.recoveredWorkspaceConfirm({ workspaceId: w.workspaceId, fingerprint: w.fingerprint, acknowledgeProblems: ack });
      if (r.ok) await onConfirmed();
      else {
        setError(r.error);
        if (r.code === 'stale' || r.code === 'not-pending') await onConfirmed();
      }
    } finally {
      setBusy(false);
    }
  }

  const tracker = w.tracker;
  return (
    <div className={styles.field} data-testid={`recovered-workspace-${w.workspaceId}`}>
      <Text weight="bold">{w.name ?? '(invalid workspace)'}</Text>
      <ul className={styles.hint} data-testid={`recovered-facts-${w.workspaceId}`}>
        <li>Workspace ID: {w.workspaceId}</li>
        <li>
          From installation {w.sourceInstallationId}, {VIA[w.via]} on {w.detectedAt}
        </li>
        {tracker ? (
          <li>
            Tracker: {tracker.kind === 'youtrack' ? 'YouTrack' : 'Jira'} at {tracker.server}
            {tracker.account ? ` as ${tracker.account}` : ''}
          </li>
        ) : (
          <li>Tracker: unknown (the stored workspace is invalid)</li>
        )}
        <li data-testid={`recovered-credential-${w.workspaceId}`}>
          Credential reference {tracker?.credentialRef ? `"${tracker.credentialRef}"` : '(none)'}:{' '}
          {w.credential.valid ? 'valid on this computer' : `not usable on this computer. ${w.credential.problem}`}
        </li>
        {w.operations.map((o) => (
          <li key={o.id}>
            Operation {o.id} ({o.kind}): {o.status}
          </li>
        ))}
        {w.conflicts.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      {problems && (
        <div className={styles.inline}>
          <Checkbox
            data-testid={`recovered-ack-${w.workspaceId}`}
            checked={ack}
            aria-label="I have checked the problems shown"
            onChange={() => setAck(!ack)}
          />
          <Text>I have checked the problems shown; the workspace stays as it is.</Text>
        </div>
      )}
      <div className={styles.inline}>
        <Button
          data-testid={`recovered-confirm-${w.workspaceId}`}
          kind="secondary"
          loading={busy}
          disabled={busy || (problems && !ack)}
          onClick={() => void confirm()}
        >
          Confirm this workspace
        </Button>
      </div>
      {error && <AttentionBox data-testid={`recovered-error-${w.workspaceId}`} type="negative" title="Not confirmed" text={error} />}
    </div>
  );
}

export function RecoveredWorkspacesSection() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: RECOVERED_WORKSPACES_QUERY_KEY, queryFn: () => window.vermilian.recoveredWorkspacesList() });
  const r = list.data;
  if (!r) return null;
  if (r.ok && r.workspaces.length === 0) return null;

  async function refresh() {
    await qc.invalidateQueries({ queryKey: RECOVERED_WORKSPACES_QUERY_KEY });
  }

  return (
    <section className={styles.card} data-testid="recovered-workspaces">
      <Heading>Recovered workspaces</Heading>
      {!r.ok ? (
        <AttentionBox
          data-testid="recovered-workspaces-error"
          type="negative"
          title="Recovered workspaces cannot be read"
          text={`${r.error} Until they can, a workspace recovered from another computer is not used with its tracker.`}
        />
      ) : (
        <>
          <AttentionBox
            data-testid="recovered-workspaces-summary"
            type="warning"
            title="Workspaces from another computer's state database"
            text={
              'These workspaces came from another computer. Until you confirm each one, nothing is sent to its tracker and no ' +
              'credential is used for it. Check that each is the workspace you expect, on the tracker you expect. Credentials are ' +
              'never copied or rebound: a reference that does not work here stays as it is until you set it up in Settings. ' +
              'To move workspaces between computers, use workspace export and import instead.'
            }
          />
          {r.workspaces.map((w) => (
            <RecoveredWorkspace key={w.workspaceId} w={w} onConfirmed={refresh} />
          ))}
        </>
      )}
    </section>
  );
}
