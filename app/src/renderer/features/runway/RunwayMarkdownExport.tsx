// Export Markdown… (VERM-279): the header action beside Import from
// Markdown…, and the result shown under the header. The main process reads
// the Runway, writes the Markdown (VERM-278), shows Save As and writes the
// file; this component only asks and reports. Self-contained, so the import
// controls beside it are untouched.

import React, { useState } from 'react';
import { AttentionBox, Button } from '@vibe/core';
import type { RunwayTicketsResult } from '../../../shared/runwayTicket';
import { exportFeedback, knownTickets, type ExportFeedback } from './exportFeedback';
import styles from './RunwayView.module.css';

export function useRunwayMarkdownExport(workspaceId: string, tickets: RunwayTicketsResult | undefined) {
  const [exporting, setExporting] = useState(false);
  const [feedback, setFeedback] = useState<ExportFeedback | null>(null);

  async function run() {
    setFeedback(null);
    setExporting(true);
    try {
      setFeedback(exportFeedback(await window.vermilian.runwayMarkdownExport({ workspaceId, known: knownTickets(tickets) })));
    } catch (err) {
      setFeedback({ kind: 'failure', title: 'The Runway was not exported', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setExporting(false);
    }
  }

  const button = (
    <Button size="small" kind="secondary" data-testid="runway-export-markdown" loading={exporting} disabled={exporting} onClick={() => void run()}>
      Export Markdown…
    </Button>
  );

  const banner = feedback && (
    <div className={styles.banner} data-testid="runway-export-result" data-kind={feedback.kind}>
      <AttentionBox
        type={feedback.kind === 'success' ? 'positive' : 'negative'}
        title={feedback.title}
        text={feedback.text}
        data-testid={feedback.kind === 'success' ? 'runway-export-success' : 'runway-export-error'}
        onClose={() => setFeedback(null)}
      />
      {feedback.kind === 'success' && feedback.details.length > 0 && (
        <ul className={styles.exportDetails} data-testid="runway-export-details">
          {feedback.details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  );

  return { button, banner, exporting };
}
