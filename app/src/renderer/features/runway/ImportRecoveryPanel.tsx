// An earlier import with projects that did not finish (VERM-148, VERM-147):
// each one waiting for Kevin's choice, read through
// runwayImportAssociationAwaiting, with Complete, Discard and Leave
// unresolved offered only when their prerequisites verify. Nothing is replayed
// automatically. Shown in the import preview, where it blocks another Apply.

import React, { useState } from 'react';
import { Button, Text } from '@vibe/core';
import type { RunwayImportAssociationAction, RunwayImportAssociationAwaiting } from '../../../shared/ipc';
import { recoveryLine } from './importProjects';
import type { ImportWorkspaceOption } from './importPreview';
import styles from './RunwayMarkdownImport.module.css';

export interface ImportRecoveryPanelProps {
  items: readonly RunwayImportAssociationAwaiting[];
  workspaces: readonly ImportWorkspaceOption[];
  frozen: boolean;
  /** After a choice: read the list, the Runways and the workspaces again. */
  onDecided(): Promise<void> | void;
}

const LABEL: Record<RunwayImportAssociationAction, string> = { complete: 'Complete', discard: 'Discard', leave: 'Leave unresolved' };

export function ImportRecoveryPanel({ items, workspaces, frozen, onDecided }: ImportRecoveryPanelProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function decide(operationId: string, action: RunwayImportAssociationAction) {
    setBusy(operationId);
    setMessage(null);
    try {
      const r = await window.vermilian.runwayImportAssociationDecide(operationId, action);
      setMessage(r.ok ? `${LABEL[action]}: the operation is now ${r.status}.` : `${LABEL[action]} was not done: ${r.message}`);
      await onDecided();
    } catch (err) {
      setMessage(`${LABEL[action]} was not done: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  }
  if (items.length === 0 && !message) return null;
  return (
    <div className={styles.failure} data-testid="import-recovery">
      {items.map((i) => (
        <div key={i.operationId} data-testid="import-recovery-item" data-operation={i.operationId} data-status={i.status}>
          <Text type="text2">{recoveryLine(i, workspaces)}</Text>
          {(['complete', 'discard', 'leave'] as const).map((a) => (
            <Button
              key={a}
              size="small"
              kind="tertiary"
              disabled={frozen || busy !== null || (a === 'complete' && !i.complete) || (a === 'discard' && !i.discard)}
              onClick={() => void decide(i.operationId, a)}
              data-testid={`import-recovery-${a}`}
            >
              {LABEL[a]}
            </Button>
          ))}
        </div>
      ))}
      {message && (
        <Text type="text2" data-testid="import-recovery-message">
          {message}
        </Text>
      )}
    </div>
  );
}
