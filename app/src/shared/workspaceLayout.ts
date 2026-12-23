// The rail's layout edit (a VermilianConfig: names, order, folders and their
// projects) turned into per-workspace article writes (VERM-53, responsibility
// 9). Under per-workspace storage each workspace is its own article, so one
// layout save becomes one merge-and-verify update per workspace that changed.
//
// New workspaces are not created here: the rail creates them as their own
// articles with an explicit backend (VERM-33). A layout save never removes a
// workspace, so a stale layout cannot delete one by omission: deleting is its
// own confirmed operation, planned by planWorkspaceDelete (VERM-72).
//
// Pure TypeScript: no Electron, no React.

import { setWorkspaceProjects, type VermilianConfig } from './workspace';
import type { WorkspaceArticleEntry } from './workspaceArticle';
import type { WorkspaceDocument } from './workspaceSchema';
import { mergeWorkspaceEdit, stableStringify } from './workspaceMerge';
import { layoutRenameRefusal } from './workspaceName';

export type LayoutWritePlan =
  | { ok: true; writes: Array<{ base: WorkspaceDocument; edited: WorkspaceDocument }> }
  | { ok: false; error: string };

/**
 * The writes for one layout edit. `baseLayout` is the layout the edit was made
 * from (VERM-151): only what the edit changed from it is written, and that is
 * merged into what the articles hold now. Comparing the edit with the current
 * articles instead would turn every stale difference into an edit, reverting
 * another computer's change.
 *
 * Every write is merged here first, so a conflict in any workspace saves
 * nothing. Writes that add a project somewhere come before the others, so a
 * failure part-way through a move leaves the project in both workspaces rather
 * than in neither.
 */
export function planLayoutWrites(
  config: VermilianConfig,
  baseLayout: VermilianConfig,
  existing: ReadonlyMap<string, WorkspaceArticleEntry>,
  options: { sharedMembership?: boolean } = {},
): LayoutWritePlan {
  const inConfig = new Set(config.workspaces.map((w) => w.id));
  const baseById = new Map(baseLayout.workspaces.map((w) => [w.id, w]));
  for (const w of baseLayout.workspaces) {
    if (inConfig.has(w.id) || !existing.has(w.id)) continue;
    return {
      ok: false,
      error: `Workspace "${w.name}" cannot be removed from the rail while per-workspace storage is active. Nothing was saved. Its configuration article was kept.`,
    };
  }
  // A workspace that cannot be read cannot be checked for what it holds now.
  for (const ws of config.workspaces) {
    const entry = existing.get(ws.id);
    if (entry && entry.status !== 'ok') return { ok: false, error: entry.message };
  }
  // A rename must leave a name no other workspace has (VERM-283).
  const storedNames = new Map(
    [...existing].flatMap(([id, e]): Array<[string, string]> => (e.status === 'ok' ? [[id, e.document.name]] : [])),
  );
  const renameRefused = layoutRenameRefusal(config, baseLayout, storedNames);
  if (renameRefused) return { ok: false, error: renameRefused };
  const writes: Array<{ base: WorkspaceDocument; edited: WorkspaceDocument; adds: boolean }> = [];
  const layoutOf = (w: VermilianConfig['workspaces'][number]) => ({ name: w.name, order: w.order, folders: w.folders });
  const projectsOf = (folders: WorkspaceDocument['folders']) => new Set(folders.flatMap((f) => f.projectIds));
  for (const ws of config.workspaces) {
    const was = baseById.get(ws.id);
    if (was && stableStringify(layoutOf(ws)) === stableStringify(layoutOf(was))) continue; // not edited
    const entry = existing.get(ws.id);
    if (!entry) {
      return {
        ok: false,
        error: was
          ? `Workspace "${ws.name}" was deleted on another computer. Nothing was saved.`
          : `Workspace ${ws.id} has no configuration article. Nothing was saved.`,
      };
    }
    if (!was) return { ok: false, error: `Workspace "${ws.name}" was not in the list this change was made from. Nothing was saved.` };
    if (entry.status !== 'ok') return { ok: false, error: entry.message };
    const base: WorkspaceDocument = { ...entry.document, ...layoutOf(was) };
    const edited: WorkspaceDocument = { ...entry.document, ...layoutOf(ws) };
    const merged = mergeWorkspaceEdit(base, edited, entry.document);
    if (!merged.ok) {
      return {
        ok: false,
        error:
          `Workspace "${entry.document.name}" was changed on another computer in a way that conflicts with this change ` +
          `(${merged.conflicts.map((c) => c.path || 'workspace').join(', ')}). Nothing was saved. Check it and try again.`,
      };
    }
    if (stableStringify(merged.document) === stableStringify(entry.document)) continue; // already so
    const before = projectsOf(entry.document.folders);
    writes.push({ base, edited, adds: [...projectsOf(merged.document.folders)].some((id) => !before.has(id)) });
  }
  // A project this edit moves must not end up in two workspaces because another
  // computer moved it first: that is a conflict the user has to settle. With
  // shared membership on (VERM-134) a project in two workspaces is the point,
  // and nothing here applies.
  const editedIds = new Set(writes.map((w) => w.edited.workspaceId));
  for (const w of options.sharedMembership ? [] : writes) {
    const added = [...projectsOf(w.edited.folders)].filter((id) => !projectsOf(w.base.folders).has(id));
    for (const [id, e] of existing) {
      if (id === w.edited.workspaceId || e.status !== 'ok' || editedIds.has(id)) continue;
      if (e.document.backend.kind !== 'youtrack' || w.edited.backend.kind !== 'youtrack') continue; // Jira selections are not exclusive
      const clash = added.find((pid) => projectsOf(e.document.folders).has(pid));
      if (clash) {
        return { ok: false, error: `Project ${clash} was added to workspace "${e.document.name}" on another computer. Nothing was saved. Check it and try again.` };
      }
    }
  }
  writes.sort((a, b) => Number(b.adds) - Number(a.adds));
  return { ok: true, writes: writes.map(({ base, edited }) => ({ base, edited })) };
}

export type WorkspaceDeletePlan =
  | {
      ok: true;
      // Written before the delete, so a failure can never lose the projects.
      destinationWrite: { base: WorkspaceDocument; edited: WorkspaceDocument } | null;
      // The article version this plan was made from.
      expectedUpdated: number;
    }
  | { ok: false; error: string };

const backendAddress = (d: WorkspaceDocument) =>
  (d.backend.kind === 'youtrack' ? d.backend.serverUrl : d.backend.siteUrl).replace(/\/+$/, '');

/** Check a workspace can be deleted and work out where its projects go. */
export function planWorkspaceDelete(
  workspaceId: string,
  destinationId: string | null,
  existing: ReadonlyMap<string, WorkspaceArticleEntry>,
  newFolderId: string,
): WorkspaceDeletePlan {
  const target = existing.get(workspaceId);
  if (!target) return { ok: false, error: `Workspace ${workspaceId} has no configuration article. Nothing was deleted.` };
  if (target.status !== 'ok') return { ok: false, error: target.message };
  const hasAnother = [...existing.values()].some((e) => e.workspaceId !== workspaceId && e.status === 'ok');
  if (!hasAnother) return { ok: false, error: 'At least one workspace must exist. Nothing was deleted.' };

  const source = target.document;
  const expectedUpdated = target.updated;
  if (destinationId === null) return { ok: true, destinationWrite: null, expectedUpdated };

  const entry = existing.get(destinationId);
  if (destinationId === workspaceId || !entry) {
    return { ok: false, error: 'The workspace chosen for its projects is not available. Nothing was deleted.' };
  }
  if (entry.status !== 'ok') return { ok: false, error: entry.message };
  const base = entry.document;
  if (base.backend.kind !== source.backend.kind || backendAddress(base) !== backendAddress(source)) {
    return {
      ok: false,
      error: `"${base.name}" uses a different server, so it cannot hold the projects from "${source.name}". Nothing was deleted.`,
    };
  }

  const moving = source.folders.flatMap((f) => f.projectIds);
  if (moving.length === 0) return { ok: true, destinationWrite: null, expectedUpdated };

  const current = base.folders.flatMap((f) => f.projectIds);
  const moved = setWorkspaceProjects(
    { version: 1, activeWorkspaceId: base.workspaceId, workspaces: [{ id: base.workspaceId, name: base.name, order: base.order, folders: base.folders }] },
    base.workspaceId,
    [...current, ...moving.filter((id) => !current.includes(id))],
    newFolderId,
  );
  // Board settings follow their project; the destination's own settings win.
  const boards = Object.fromEntries(Object.entries(source.boards).filter(([id]) => moving.includes(id)));
  const edited: WorkspaceDocument = {
    ...base,
    folders: moved.workspaces[0].folders,
    boards: { ...boards, ...base.boards },
  };
  return { ok: true, destinationWrite: { base, edited }, expectedUpdated };
}
