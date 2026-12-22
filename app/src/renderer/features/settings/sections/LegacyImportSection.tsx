// Settings → Workspace storage → Import from old shared configuration…
// (VERM-254, ADR-0015 D9): on a computer that keeps its own workspaces, a
// deliberate, previewed import of workspaces it does not have. YouTrack is
// read once, by the preview; nothing in it is ever changed.

import { useState } from 'react';
import { AttentionBox, Button, Checkbox } from '@vibe/core';
import { resolveLegacyImportSelection, stampLabel, type LegacyImportPreview } from '../../../../shared/legacyImport';
import { credentialLabel, localDataLabel, projectCountLabel } from '../../../../shared/machineLocalMigration';
import styles from '../SettingsView.module.css';

export function LegacyImportSection({ onImported }: { onImported: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<LegacyImportPreview | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setOutcome(null);
    try {
      await work();
    } catch (e) {
      setOutcome({ ok: false, message: (e as Error).message });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const handlePreview = () => run(async () => {
    setPreview(null);
    setChosen([]);
    const r = await window.vermilian.previewLegacyImport();
    if (r.ok) setPreview(r.preview);
    else setOutcome({ ok: false, message: r.message });
  });

  const handleImport = () => run(async () => {
    if (!preview) return;
    const r = await window.vermilian.applyLegacyImport({ previewId: preview.previewId, selected: chosen });
    setOutcome({ ok: r.ok, message: r.message });
    if (!r.ok) return;
    setPreview(null);
    await onImported();
  });

  const selection = preview && chosen.length > 0 ? resolveLegacyImportSelection(preview.rows, chosen) : null;
  const toggle = (id: string, on: boolean) => setChosen((c) => (on ? [...new Set([...c, id])] : c.filter((x) => x !== id)));

  return (
    <div data-testid="legacy-import-section">
      <p className={styles.hint}>
        Bring in a workspace that was left in the old shared configuration in YouTrack. It is read only when you ask, shown
        first, and never changed.
      </p>
      <Button data-testid="legacy-import-btn" kind="tertiary" loading={busy && !confirming} disabled={busy} onClick={() => void handlePreview()}>
        Import from old shared configuration…
      </Button>

      {outcome && (
        <div data-testid="legacy-import-outcome" data-ok={String(outcome.ok)}>
          <AttentionBox
            type={outcome.ok ? 'positive' : 'negative'}
            title={outcome.ok ? 'Imported to this computer.' : 'Nothing was imported.'}
            text={outcome.message}
          />
        </div>
      )}

      {preview && (
        <div data-testid="legacy-import-preview">
          <table className={styles.hint} data-testid="legacy-import-table">
            <thead>
              <tr>
                <th>Import</th><th>Workspace</th><th>Article and last change</th><th>Backend</th><th>Credential</th><th>Projects</th><th>Kept on this computer</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r) => (
                <tr key={r.workspaceId} data-testid={`legacy-import-row-${r.workspaceId}`} data-status={r.status}>
                  <td>
                    <Checkbox
                      data-testid={`legacy-import-select-${r.workspaceId}`}
                      aria-label={`Import ${r.name || r.workspaceId}`}
                      checked={chosen.includes(r.workspaceId)}
                      disabled={r.status !== 'importable' || busy || confirming}
                      onChange={(e) => toggle(r.workspaceId, (e.target as HTMLInputElement).checked)}
                    />
                  </td>
                  <td>{r.name || '(no name)'} <code>{r.workspaceId}</code></td>
                  <td data-testid={`legacy-import-stamp-${r.workspaceId}`}>{r.articles.map(stampLabel).join('; ') || '—'}</td>
                  <td>{r.backend ? `${r.backend === 'jira' ? 'Jira' : 'YouTrack'} ${r.connection ?? ''}` : '—'}</td>
                  <td>{r.credential ? credentialLabel(r.credential) : '—'}</td>
                  <td>{projectCountLabel(r.projectCount)}</td>
                  <td data-testid={`legacy-import-local-${r.workspaceId}`}>{localDataLabel(r.local, r.youtrackDismissals)}</td>
                  <td data-testid={`legacy-import-reason-${r.workspaceId}`}>
                    {r.reason}
                    {r.errors.length > 0 && <div>{r.errors.join('; ')}</div>}
                    {r.cleared.map((c) => <div key={c.which} data-testid={`legacy-import-cleared-${c.which}-${r.workspaceId}`}>{c.message}</div>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.rows.length === 0 && <p className={styles.hint} data-testid="legacy-import-empty">The shared configuration holds no workspaces.</p>}
          <ul className={styles.hint} data-testid="legacy-import-notes">
            {preview.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
          {!confirming && (
            <Button data-testid="legacy-import-apply-btn" kind="secondary" disabled={!selection?.ok || busy} onClick={() => setConfirming(true)}>
              Import selected workspaces…
            </Button>
          )}
          {confirming && selection?.ok && (
            <div data-testid="legacy-import-confirm">
              <p className={styles.hint}>
                Import {selection.selected.length} workspace{selection.selected.length === 1 ? '' : 's'} as read at{' '}
                {preview.readAt.slice(0, 19).replace('T', ' ')} UTC? The copy on this computer is then independent of the shared one.
              </p>
              <div className={styles.inline}>
                <Button data-testid="legacy-import-cancel" kind="tertiary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
                <Button data-testid="legacy-import-confirm-btn" kind="primary" loading={busy} onClick={() => void handleImport()}>Yes, import</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
