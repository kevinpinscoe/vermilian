// Settings → Workspace storage → Move workspaces to this computer (ADR-0015
// D8, VERM-251): the preflight, the saved migration source and the preview,
// where every workspace is listed and Kevin chooses what moves. Applying the
// selection is not in this build (VERM-252); nothing here changes the
// computer's configuration, only saves the migration source.

import { useMemo, useState } from 'react';
import { AttentionBox, Button, Checkbox } from '@vibe/core';
import {
  credentialLabel,
  defaultSelection,
  localDataLabel,
  projectCountLabel,
  resolveMigrationSelection,
  selectionSummary,
  type MigrationPreview,
  type PreflightRefusal,
} from '../../../../shared/machineLocalMigration';
import styles from '../SettingsView.module.css';

export function WorkspaceMoveSection() {
  const [busy, setBusy] = useState(false);
  const [refusals, setRefusals] = useState<PreflightRefusal[] | null>(null);
  const [preview, setPreview] = useState<MigrationPreview | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);

  async function handlePreview() {
    setBusy(true);
    setRefusals(null);
    setPreview(null);
    try {
      const r = await window.vermilian.previewWorkspaceMove();
      if (r.ok) {
        setPreview(r.preview);
        setChosen(defaultSelection(r.preview));
      } else {
        setRefusals(r.refusals);
      }
    } catch (e) {
      setRefusals([{ code: 'backup-failed', message: (e as Error).message }]);
    } finally {
      setBusy(false);
    }
  }

  const selection = useMemo(() => (preview && !preview.stop ? resolveMigrationSelection(preview, chosen) : null), [preview, chosen]);
  const toggle = (id: string, on: boolean) => setChosen((c) => (on ? [...new Set([...c, id])] : c.filter((x) => x !== id)));

  return (
    <div data-testid="move-section">
      <p className={styles.hint}>
        Move workspaces to this computer: their configuration is then kept here, not in YouTrack. First Vermilian checks this
        computer, saves a verified copy of the configuration and local data, and shows every workspace so you can choose. Nothing
        changes until you confirm.
      </p>
      <div className={styles.inline}>
        <Button data-testid="move-preview-btn" kind="tertiary" loading={busy} onClick={() => void handlePreview()}>
          Preview moving workspaces to this computer
        </Button>
      </div>

      {refusals && (
        <AttentionBox
          data-testid="move-refusals"
          type="negative"
          title="The move cannot start. Nothing was changed."
          text={refusals.map((r) => r.message).join(' ')}
        />
      )}

      {preview && (
        <div data-testid="move-preview" data-source-id={preview.sourceId}>
          <p className={styles.hint} data-testid="move-source">Migration source saved and verified: {preview.sourceId}</p>
          {preview.stop && (
            <AttentionBox
              data-testid="move-stop"
              type="negative"
              title="The move stops here. Nothing was changed."
              text={[preview.stop.message, ...preview.stop.recovery].join(' ')}
            />
          )}
          <table className={styles.hint} data-testid="move-table">
            <thead>
              <tr>
                <th>Move</th><th>Workspace</th><th>Backend</th><th>Credential</th><th>Projects</th><th>On this computer</th><th>Why</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r) => (
                <tr key={r.workspaceId} data-testid={`move-row-${r.workspaceId}`} data-status={r.status} data-credential={r.credential.state}>
                  <td>
                    <Checkbox
                      data-testid={`move-select-${r.workspaceId}`}
                      aria-label={`Move ${r.name || r.workspaceId}`}
                      checked={chosen.includes(r.workspaceId)}
                      disabled={r.status === 'invalid' || r.active || preview.stop !== null}
                      onChange={(e) => toggle(r.workspaceId, (e.target as HTMLInputElement).checked)}
                    />
                  </td>
                  <td>
                    {r.name || '(no name)'} <code>{r.workspaceId}</code>
                    {r.active && ' — active'}
                  </td>
                  <td>{r.backend ? `${r.backend === 'jira' ? 'Jira' : 'YouTrack'} ${r.connection ?? ''}` : '—'}</td>
                  <td data-testid={`move-credential-${r.workspaceId}`}>{credentialLabel(r.credential)}</td>
                  <td data-testid={`move-projects-${r.workspaceId}`}>{projectCountLabel(r.projectCount)}</td>
                  <td data-testid={`move-local-${r.workspaceId}`}>{localDataLabel(r.local, r.youtrackDismissals)}</td>
                  <td data-testid={`move-reason-${r.workspaceId}`}>
                    {r.reason}
                    {r.errors.length > 0 && <div data-testid={`move-errors-${r.workspaceId}`}>{r.errors.join('; ')}</div>}
                    {r.action && <div data-testid={`move-action-${r.workspaceId}`}>{r.action}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {selection && (
            <p data-testid="move-summary" className={styles.hint}>
              {selection.ok ? selectionSummary(selection.selection) : selection.message}
            </p>
          )}
          <ul data-testid="move-notes" className={styles.hint}>
            {preview.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
          <Button data-testid="move-apply-btn" kind="secondary" disabled>
            Move selected workspaces…
          </Button>
          <p className={styles.hint}>Applying the move is not available in this build yet. The saved migration source is all that changed.</p>
        </div>
      )}
    </div>
  );
}
