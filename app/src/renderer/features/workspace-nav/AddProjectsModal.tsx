import React, { useEffect, useMemo, useState } from 'react';
import { useUnsavedDraft } from '../quit/useUnsavedDraft';
import { useQueryClient } from '@tanstack/react-query';
import { Modal, ModalContent, ModalBasicLayout, ModalHeader, Button } from '@vibe/core';
import type { VermilianConfig, YouTrackProject } from '../../../shared/workspace';
import { filterProjects, setWorkspaceProjects } from '../../../shared/workspace';
import styles from './AddProjectsModal.module.css';
import modalLayout from '../../components/ModalLayout.module.css';
import { PROJECTS_QUERY_KEY } from './api';

interface AddProjectsModalProps {
  config: VermilianConfig;
  workspaceId: string;
  workspaceName: string;
  allProjects: YouTrackProject[];
  /** Why the project list could not be read, if it could not (VERM-233). */
  unavailable?: string | null;
  onClose: () => void;
  /** Saves the layout; rejects when the save failed (VERM-123). */
  onSave: (config: VermilianConfig, base: VermilianConfig) => Promise<void>;
  /** Shared project membership is on (VERM-134): checking a project adds it here and moves nothing. */
  shared?: boolean;
  // Shared membership is off but could be turned on in Settings (VERM-134).
  sharedAvailable?: boolean;
}

/**
 * Picks which YouTrack projects belong to a workspace.
 *
 * This is the only route into a workspace that holds no projects: the rail's
 * right-click "Move to workspace" menu needs a visible project row to open on,
 * which an empty workspace by definition has none of.
 *
 * Without shared membership, membership is exclusive, so checking a project
 * here moves it out of whatever workspace it sits in today — the row shows
 * that origin, and a notice appears once any such move is staged. With shared
 * membership on (VERM-134), checking adds the project here and unchecking
 * removes it from here only; the row lists the other workspaces holding it.
 *
 * The search box only narrows what is shown. Ticks on rows it hides are kept,
 * saved, and counted in the move notice (VERM-13).
 *
 * Each row shows the project's short name as well as its long name, and the
 * search ranks short-name matches first (VERM-120). Opening the dialog
 * refetches the project list, so a project renamed in YouTrack appears under
 * its new name without a Force resync.
 */
export function AddProjectsModal({
  config, workspaceId, workspaceName, allProjects, unavailable = null, onClose, onSave, shared = false, sharedAvailable = false,
}: AddProjectsModalProps) {
  // Where each project lives right now, so a row can show "in <workspace>".
  // Other workspaces only, on this workspace's own tracker.
  const othersByProjectId = useMemo(() => {
    const map = new Map<string, string[]>();
    const key = config.workspaces.find((w) => w.id === workspaceId)?.backendKey;
    for (const ws of config.workspaces.slice().sort((a, b) => a.order - b.order)) {
      if (ws.id === workspaceId || ws.backendKey !== key) continue;
      for (const id of new Set(ws.folders.flatMap((f) => f.projectIds))) map.set(id, [...(map.get(id) ?? []), ws.name]);
    }
    return map;
  }, [config, workspaceId]);
  const originByProjectId = useMemo(
    () => new Map([...othersByProjectId].map(([id, names]) => [id, names[0]])),
    [othersByProjectId],
  );

  // The layout the dialog opened with. Ticks are relative to it, so a project added or removed on another computer
  // while the dialog is open is neither undone nor re-done (VERM-151).
  const [openedWith] = useState(config);

  const initiallyHere = useMemo(() => {
    const ws = openedWith.workspaces.find((w) => w.id === workspaceId);
    return new Set(ws?.folders.flatMap((f) => f.projectIds) ?? []);
  }, [openedWith, workspaceId]);

  const queryClient = useQueryClient();
  useEffect(() => {
    void queryClient.refetchQueries({ queryKey: PROJECTS_QUERY_KEY });
  }, [queryClient]);

  const [selected, setSelected] = useState<Set<string>>(() => new Set(initiallyHere));
  const [query, setQuery] = useState('');
  const visibleProjects = useMemo(() => filterProjects(allProjects, query), [allProjects, query]);

  function toggle(projectId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  // Checked projects that currently belong to a different workspace. With
  // shared membership nothing moves, so there is nothing to warn about.
  const movingFromElsewhere = shared ? [] : allProjects.filter(
    (p) => selected.has(p.id) && !initiallyHere.has(p.id) && originByProjectId.has(p.id),
  );

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Closes only once the save has succeeded. A failed save keeps the dialog,
  // and every tick in it, open to try again (VERM-123: Save and quit once lost
  // the selections when the save failed after the dialog had already closed).
  async function handleSave(): Promise<boolean> {
    // Only the ticks the user changed, applied to the layout as it is now. Keeps
    // the order projects appear in the rail rather than click order.
    const here = new Set(config.workspaces.find((w) => w.id === workspaceId)?.folders.flatMap((f) => f.projectIds) ?? []);
    const ids = allProjects
      .filter((p) => (selected.has(p.id) === initiallyHere.has(p.id) ? here.has(p.id) : selected.has(p.id)))
      .map((p) => p.id);
    // Projects the list does not show (archived, say) stay as they are.
    for (const id of here) if (!allProjects.some((p) => p.id === id)) ids.push(id);
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(setWorkspaceProjects(config, workspaceId, ids, `folder-${Date.now()}`, { shared }), config);
    } catch (e) {
      setSaveError(e instanceof Error && e.message ? e.message : 'The projects could not be saved.');
      return false;
    } finally {
      setSaving(false);
    }
    onClose();
    return true;
  }

  // Quitting asks about ticks not yet saved (VERM-123), and Save and quit
  // uses handleSave, so it learns whether the save really happened.
  const addProjectsDirty = selected.size !== initiallyHere.size || [...selected].some((id) => !initiallyHere.has(id));
  useUnsavedDraft(`add-projects-${workspaceId}`, `Add projects to “${workspaceName}”`, addProjectsDirty, handleSave);

  return (
    <Modal id="add-projects-modal" show onClose={onClose} size="medium">
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title={`Add projects to “${workspaceName}”`} />
        <ModalContent>
          <div className={styles.intro} data-testid="add-projects-intro">
            {shared
              ? 'A project can be in several workspaces. Checking one adds it here and keeps it in its other workspaces; unchecking removes it from this workspace only.'
              : 'Projects belong to one workspace at a time. Unchecking a project leaves it unassigned rather than deleting it.'}
          </div>

          {unavailable ? (
            // Not "no projects": the list could not be read (VERM-233).
            <div className={styles.empty} role="alert" data-testid="add-projects-unavailable">
              The YouTrack project list cannot be read: {unavailable}
            </div>
          ) : allProjects.length === 0 ? (
            <div className={styles.empty}>No YouTrack projects available.</div>
          ) : (
            <>
              <input
                type="search"
                className={styles.search}
                placeholder="Filter by key or name"
                aria-label="Filter projects"
                data-testid="add-projects-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoFocus
              />
              {visibleProjects.length === 0 ? (
                <div className={styles.empty} data-testid="add-projects-no-match">
                  No projects match “{query.trim()}”.
                </div>
              ) : (
                <div className={styles.list} data-testid="add-projects-list">
                  {visibleProjects.map((p) => {
                    const origin = originByProjectId.get(p.id);
                    const others = othersByProjectId.get(p.id) ?? [];
                    const here = initiallyHere.has(p.id);
                    return (
                      <label
                        key={p.id}
                        className={styles.row}
                        data-testid="add-projects-row"
                        data-project-name={p.name}
                        data-project-key={p.shortName}
                      >
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={selected.has(p.id)}
                          onChange={() => toggle(p.id)}
                          aria-label={`${p.name} (${p.shortName})`}
                        />
                        <span className={styles.projectKey} data-testid="add-projects-key">{p.shortName}</span>
                        <span className={styles.projectName}>{p.name}</span>
                        {shared && (here || others.length > 0) ? (
                          <span className={styles.origin} data-testid="add-projects-origin">
                            {[...(here ? ['this workspace'] : []), ...others.map((n) => `“${n}”`)].join(', ').replace(/^/, 'in ')}
                          </span>
                        ) : here ? (
                          <span className={styles.origin}>in this workspace</span>
                        ) : origin ? (
                          <span className={styles.origin}>in “{origin}”</span>
                        ) : (
                          <span className={`${styles.origin} ${styles.originUnassigned}`}>unassigned</span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {movingFromElsewhere.length > 0 && (
            <div className={styles.moveNotice} data-testid="add-projects-move-notice">
              {movingFromElsewhere.length === 1
                ? `“${movingFromElsewhere[0].name}” will move out of “${originByProjectId.get(movingFromElsewhere[0].id)}”.`
                : `${movingFromElsewhere.length} projects will move out of their current workspace.`}
              {sharedAvailable && (
                <div data-testid="add-projects-shared-hint">
                  To keep a project in more than one workspace, turn on Shared project membership in
                  Settings → Workspace storage.
                </div>
              )}
            </div>
          )}

          {saveError && (
            <div className={styles.moveNotice} role="alert" data-testid="add-projects-save-error">
              {saveError}
            </div>
          )}

          <div className={styles.footer}>
            <Button kind="tertiary" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button
              kind="primary"
              data-testid="add-projects-save"
              onClick={() => void handleSave()}
              loading={saving}
            >
              Save
            </Button>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}
