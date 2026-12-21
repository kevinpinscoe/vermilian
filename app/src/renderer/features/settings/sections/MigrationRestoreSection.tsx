// Settings → Workspace storage → Restore to before migration (ADR-0015 D10,
// VERM-253): the checks, what would be put back, and the confirmation. The
// next start carries it out; nothing changes before it.

import { useState } from 'react';
import { AttentionBox, Button } from '@vibe/core';
import { useQueryClient } from '@tanstack/react-query';
import { restoreFileLabel, type MigrationRestorePreview } from '../../../../shared/migrationRestore';
import { MIGRATION_RESTORE_QUERY_KEY } from '../api';
import styles from '../SettingsView.module.css';

export function MigrationRestoreSection() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<MigrationRestorePreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (e) {
      setPreview(null);
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const check = () =>
    run(async () => {
      setPreview(null);
      const r = await window.vermilian.previewMigrationRestore();
      if (r.ok) setPreview(r.preview);
      else setProblem(r.refusals.join(' '));
    });

  const confirm = (p: MigrationRestorePreview) =>
    run(async () => {
      const r = await window.vermilian.requestMigrationRestore({ sourceId: p.sourceId, sealSha256: p.sealSha256, operationId: p.operationId });
      setPreview(null);
      if (!r.ok) setProblem(r.message);
      // Vermilian now restarts; if the quit is cancelled, the banner says the restore is waiting.
      await qc.invalidateQueries({ queryKey: MIGRATION_RESTORE_QUERY_KEY });
    });

  return (
    <div data-testid="restore-section">
      <p className={styles.hint}>
        Undo the move: put this computer&apos;s data back as it was just before its workspaces moved here, from the copy saved then.
      </p>
      {!preview && (
        <Button data-testid="restore-preview-btn" kind="tertiary" loading={busy} onClick={() => void check()}>
          Restore to before migration…
        </Button>
      )}
      {problem && <AttentionBox data-testid="restore-refusals" type="negative" title="The restore cannot start. Nothing was changed." text={problem} />}
      {preview && (
        <div data-testid="restore-confirm">
          <p className={styles.hint} data-testid="restore-source">
            Put back the data saved {new Date(preview.takenAt).toLocaleString()} ({preview.sourceId}, verified)?
          </p>
          <ul className={styles.hint} data-testid="restore-files">
            {preview.files.map((f) => <li key={f.name}>{restoreFileLabel(f)}</li>)}
          </ul>
          <ul className={styles.hint} data-testid="restore-notes">
            {preview.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
          <p className={styles.hint}>Vermilian closes, restores and opens again. If it does not open again by itself, start it: the restore runs first.</p>
          <div className={styles.inline}>
            <Button data-testid="restore-cancel-btn" kind="tertiary" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </Button>
            <Button data-testid="restore-confirm-btn" kind="primary" color="negative" loading={busy} onClick={() => void confirm(preview)}>
              Restore and restart
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
