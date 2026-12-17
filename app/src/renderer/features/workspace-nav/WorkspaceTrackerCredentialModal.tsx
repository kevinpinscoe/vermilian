import React, { useEffect, useState } from 'react';
import { useUnsavedDraft } from '../quit/useUnsavedDraft';
import { Modal, ModalContent, ModalBasicLayout, ModalHeader, Button, Loader } from '@vibe/core';
import { isCredentialRef, type WorkspaceDocument } from '../../../shared/workspaceSchema';
import { describeTracker, trackerIdentityOf } from '../../../shared/trackerIdentity';
import styles from './AddProjectsModal.module.css';
import modalLayout from '../../components/ModalLayout.module.css';

interface WorkspaceTrackerCredentialModalProps {
  workspaceId: string;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Chooses which credential reference a workspace's tracker connection uses
 * (VERM-233): the route for a workspace that names none, or names one that
 * nothing on this computer provides. It edits the reference only — the name
 * of a credential, whose value each machine configures in Settings — and saves
 * through the storage-aware workspace update (the workspace's article, or the
 * state database under machine-local storage), leaving every other setting as
 * it is. Nothing here reads or stores a token. The tracker the reference is
 * bound to is shown; the main process refuses a reference that belongs on this
 * computer to another tracker or to Anthropic (VERM-233 review).
 */
export function WorkspaceTrackerCredentialModal({ workspaceId, onClose, onSaved }: WorkspaceTrackerCredentialModalProps) {
  const [base, setBase] = useState<WorkspaceDocument | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // The document the edit starts from: the base of the save's three-way merge.
  useEffect(() => {
    let live = true;
    void window.vermilian.readWorkspaceArticle(workspaceId).then((r) => {
      if (!live) return;
      if (!r.ok) setLoadError(r.message);
      else if (r.entry.status !== 'ok') setLoadError(r.entry.message);
      else {
        setBase(r.entry.document);
        setDraft(r.entry.document.backend.credentialRef ?? '');
      }
    });
    return () => { live = false; };
  }, [workspaceId]);

  const current = base?.backend.credentialRef ?? null;
  // Quitting asks about a reference typed but not saved (VERM-123).
  useUnsavedDraft(
    `workspace-tracker-credential-${workspaceId}`, `Tracker credential for “${base?.name ?? 'workspace'}”`,
    Boolean(base) && draft.trim() !== (current ?? ''), () => save(),
  );

  async function save(): Promise<boolean> {
    if (!base) return false;
    const ref = draft.trim();
    if (!isCredentialRef(ref)) {
      setSaveError('Enter a credential reference name, such as youtrack-2: lowercase letters, digits and hyphens.');
      return false;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const edited: WorkspaceDocument = { ...base, backend: { ...base.backend, credentialRef: ref } };
      const r = await window.vermilian.updateWorkspaceArticle(base, edited);
      if (!r.ok) { setSaveError(r.message); return false; }
      onSaved();
      onClose();
      return true;
    } catch (e) {
      setSaveError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  }

  const tracker = base?.backend.kind === 'jira' ? 'Jira' : 'YouTrack';
  const identity = base ? trackerIdentityOf(base.backend) : null;

  return (
    <Modal id="workspace-tracker-credential-modal" show onClose={onClose} size="small">
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title={base ? `${tracker} credential for “${base.name}”` : 'Tracker credential'} />
        <ModalContent>
          <div className={styles.intro}>
            The credential reference this workspace&apos;s {tracker} connection uses. Enter the reference&apos;s name,
            not a token — each machine sets its value in Settings. A reference may be shared with other workspaces on
            the same tracker, never with another tracker or an AI credential. Only this workspace changes.
          </div>

          {loadError ? (
            <div className={styles.empty} role="alert" data-testid="workspace-tracker-credential-error">{loadError}</div>
          ) : !base ? (
            <Loader size="small" />
          ) : (
            <>
              <div data-testid="workspace-tracker-credential-tracker">
                For: {identity ? describeTracker(identity) : `${tracker} (the server URL is not usable)`}
              </div>
              <div data-testid="workspace-tracker-credential-current">Current: {current ?? 'None'}</div>
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
                placeholder="e.g. youtrack-2"
                aria-label={`${tracker} credential reference`}
                data-testid="workspace-tracker-credential-input"
                autoComplete="off"
                spellCheck={false}
              />
              {saveError && <div className={styles.empty} role="alert" data-testid="workspace-tracker-credential-save-error">{saveError}</div>}
            </>
          )}

          <div className={styles.footer}>
            <Button kind="tertiary" onClick={onClose}>Cancel</Button>
            <Button data-testid="workspace-tracker-credential-save" disabled={!base || saving} onClick={() => void save()}>
              Save
            </Button>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
