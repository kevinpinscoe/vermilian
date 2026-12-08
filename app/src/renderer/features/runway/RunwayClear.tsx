// Clear Runway and Restore (VERM-224), for the selected workspace only.
//
// Clear Runway… opens a confirmation naming the workspace and how many
// tickets, sections and notes it removes. From there the existing Export
// Runway snapshot… writes a manual copy; Clear Runway writes an automatic
// recovery copy of its own first, in the main process, and then removes the
// rows the confirmation named — only those, and only if they have not changed
// since. Restore puts that workspace's cleared Runway back exactly, into an
// empty Runway. Nothing here writes to the tracker.

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader, Text } from '@vibe/core';
import type { RunwayClearRecovery } from '../../../shared/ipc';
import type { RunwayItem } from '../../../shared/runwayItem';
import { useToastStore } from '../../stores/toast';
import modalLayout from '../../components/ModalLayout.module.css';
import { RUNWAY_ITEMS_QUERY_KEY, RUNWAY_TICKETS_QUERY_KEY } from './api';
import styles from './RunwayView.module.css';

export const RUNWAY_CLEAR_RECOVERY_QUERY_KEY = (workspaceId: string) => ['runway-clear-recovery', workspaceId] as const;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 tickets, 1 section and 2 notes" */
export function runwayCountsText({ tickets, sections, notes }: Pick<RunwayClearRecovery, 'tickets' | 'sections' | 'notes'>): string {
  return `${plural(tickets, 'ticket', 'tickets')}, ${plural(sections, 'section', 'sections')} and ${plural(notes, 'note', 'notes')}`;
}

export function countRunway(items: readonly RunwayItem[]) {
  return {
    tickets: items.filter((i) => i.kind === 'issue').length,
    sections: items.filter((i) => i.kind === 'section').length,
    notes: items.filter((i) => i.kind === 'note').length,
  };
}

export function useRunwayClearRecovery(workspaceId: string) {
  return useQuery({
    queryKey: RUNWAY_CLEAR_RECOVERY_QUERY_KEY(workspaceId),
    queryFn: () => window.vermilian.runwayClearRecovery({ workspaceId }),
    enabled: Boolean(workspaceId),
  });
}

interface Props {
  workspaceId: string;
  workspaceName: string;
  /** The stored rows as the view shows them: the ones the confirmation names. */
  items: readonly RunwayItem[];
  /** False while the order is unread or another Runway edit is being written. */
  ready: boolean;
}

/** The Clear Runway… button and its confirmation. */
export function RunwayClearButton({ workspaceId, workspaceName, items, ready }: Props) {
  const queryClient = useQueryClient();
  const showToast = useToastStore((s) => s.show);
  const [confirming, setConfirming] = useState<RunwayItem[] | null>(null);
  const [clearing, setClearing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function open() {
    setError(null);
    setConfirming([...items]);
  }

  async function exportSnapshot() {
    setExporting(true);
    try {
      const r = await window.vermilian.runwayExportSnapshot();
      if (!r.ok) setError(`Runway snapshot not exported: ${r.error}`);
      else if (!r.canceled) showToast('positive', `Exported Runway snapshot to ${r.snapshot.path}`);
    } finally {
      setExporting(false);
    }
  }

  async function clear() {
    if (!confirming) return;
    setClearing(true);
    setError(null);
    try {
      const r = await window.vermilian.runwayClear({ workspaceId, expectedItemIds: confirming.map((i) => i.itemId) });
      if (!r.ok) {
        setError(`The Runway was not cleared: ${r.error}`);
        void queryClient.invalidateQueries({ queryKey: RUNWAY_ITEMS_QUERY_KEY(workspaceId) });
        return;
      }
      queryClient.setQueryData(RUNWAY_ITEMS_QUERY_KEY(workspaceId), r);
      void queryClient.invalidateQueries({ queryKey: RUNWAY_TICKETS_QUERY_KEY(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: RUNWAY_CLEAR_RECOVERY_QUERY_KEY(workspaceId) });
      setConfirming(null);
      showToast('positive', `Cleared the Runway of ${workspaceName}. Restore is offered above the Runway.`);
    } finally {
      setClearing(false);
    }
  }

  const counts = confirming ? countRunway(confirming) : null;
  return (
    <>
      <Button size="small" kind="tertiary" data-testid="runway-clear" disabled={!ready || items.length === 0} onClick={open}>
        Clear Runway…
      </Button>
      {confirming && counts && (
        <Modal id="runway-clear-modal" data-testid="runway-clear-modal" show size="medium" onClose={() => { if (!clearing) setConfirming(null); }}>
          <ModalBasicLayout className={modalLayout.layout}>
            <ModalHeader title={`Clear the Runway of ${workspaceName}?`} />
            <ModalContent>
              <Text type="text1" element="p" data-testid="runway-clear-summary">
                This removes {runwayCountsText(counts)} from the Runway of {workspaceName}.
              </Text>
              <Text type="text2" element="p">
                Other workspaces’ Runways, the Jira Desk, Focus, dismissals, stand-up data and workspace projects are not changed. Nothing is
                written to the tracker. A recovery copy is written first, and Restore puts this Runway back exactly.
              </Text>
              {error && <AttentionBox className={modalLayout.attention} type="negative" title="Not cleared" text={error} data-testid="runway-clear-error" />}
              <div className={styles.clearActions}>
                <Button data-testid="runway-clear-export" kind="secondary" loading={exporting} disabled={clearing} onClick={() => void exportSnapshot()}>
                  Export Runway snapshot…
                </Button>
                <Button data-testid="runway-clear-confirm" color="negative" loading={clearing} disabled={exporting} onClick={() => void clear()}>
                  Clear Runway
                </Button>
                <Button data-testid="runway-clear-cancel" kind="tertiary" disabled={clearing} onClick={() => setConfirming(null)}>
                  Cancel
                </Button>
              </div>
            </ModalContent>
          </ModalBasicLayout>
        </Modal>
      )}
    </>
  );
}

/**
 * The Restore notice for a workspace whose Runway was cleared, or replaced by
 * a Markdown import (VERM-225). After Clear Runway, Restore needs an empty
 * Runway. After a replace, Restore puts the earlier Runway back in place of
 * the rows shown — after a confirmation, and only if they are still those
 * rows — and Keep this Runway dismisses the notice.
 */
export function RunwayRestoreNotice({ workspaceId, items, ready = true }: { workspaceId: string; items: readonly RunwayItem[]; ready?: boolean }) {
  const queryClient = useQueryClient();
  const recovery = useRunwayClearRecovery(workspaceId);
  const [busy, setBusy] = useState<'restore' | 'keep' | null>(null);
  const [confirming, setConfirming] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rec = recovery.data?.ok ? recovery.data.recovery : null;
  if (!rec) return null;
  const empty = items.length === 0;
  const replaced = rec.cause === 'replace';

  async function done(r: Awaited<ReturnType<typeof window.vermilian.runwayClearRestore>>) {
    if (!r.ok) {
      setError(r.error);
      void queryClient.invalidateQueries({ queryKey: RUNWAY_ITEMS_QUERY_KEY(workspaceId) });
      return;
    }
    setConfirming(null);
    queryClient.setQueryData(RUNWAY_ITEMS_QUERY_KEY(workspaceId), r);
    void queryClient.invalidateQueries({ queryKey: RUNWAY_TICKETS_QUERY_KEY(workspaceId) });
    void queryClient.invalidateQueries({ queryKey: RUNWAY_CLEAR_RECOVERY_QUERY_KEY(workspaceId) });
  }

  async function restore(expectedItemIds?: string[]) {
    setBusy('restore');
    setError(null);
    try {
      await done(await window.vermilian.runwayClearRestore(expectedItemIds ? { workspaceId, expectedItemIds } : { workspaceId }));
    } finally {
      setBusy(null);
    }
  }

  async function keep() {
    setBusy('keep');
    setError(null);
    try {
      await done(await window.vermilian.runwayClearDismiss({ workspaceId }));
    } finally {
      setBusy(null);
    }
  }

  const when = new Date(rec.clearedAt).toLocaleString();
  const text = replaced
    ? `Replaced ${when}. Before the import it had ${runwayCountsText(rec)}.`
    : `Cleared ${when}: ${runwayCountsText(rec)}.${empty ? '' : ' Restore needs an empty Runway; clear the rows added since first.'}`;
  return (
    <div className={styles.banner} data-testid="runway-restore-notice" data-cause={rec.cause}>
      <AttentionBox type="primary" title={replaced ? 'This Runway was replaced by a Markdown import' : 'This Runway was cleared'} text={text} />
      {error && (
        <div className={styles.editError} role="alert" data-testid="runway-restore-error">
          {error}
        </div>
      )}
      {replaced && confirming ? (
        <div className={styles.clearActions} data-testid="runway-restore-confirm-box">
          <Text type="text2" element="p">
            Restore removes the {confirming.length} {confirming.length === 1 ? 'row' : 'rows'} on this Runway now and puts back the Runway from before the import.
            A backup of the Runway as it is now is written first.
          </Text>
          <Button size="small" kind="secondary" color="negative" data-testid="runway-restore-confirm" loading={busy === 'restore'} onClick={() => void restore(confirming)}>
            Restore earlier Runway
          </Button>
          <Button size="small" kind="tertiary" data-testid="runway-restore-cancel" disabled={busy !== null} onClick={() => setConfirming(null)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className={styles.clearActions}>
          <Button
            size="small"
            kind="secondary"
            data-testid="runway-restore"
            disabled={(!replaced && !empty) || !ready || busy !== null}
            loading={busy === 'restore'}
            onClick={() => (replaced && !empty ? setConfirming(items.map((i) => i.itemId)) : void restore())}
          >
            {replaced ? 'Restore earlier Runway…' : 'Restore cleared Runway'}
          </Button>
          {replaced && (
            <Button size="small" kind="tertiary" data-testid="runway-restore-keep" disabled={busy !== null} loading={busy === 'keep'} onClick={() => void keep()}>
              Keep this Runway
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
