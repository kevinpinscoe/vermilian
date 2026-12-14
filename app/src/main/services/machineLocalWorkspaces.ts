// Workspace reads on a machine-local computer (VERM-246, ADR-0015 D2/D8/D12).
//
// In machine-local mode every workspace read — the rail, Settings, board
// settings, dismissals, the master-plan pointer — comes from this computer's
// state database (workspaceStore.ts), never from a configuration article.
// The listing has the same shape as the per-workspace article listing, so
// the readers above it are shared:
//
// - a `ready` workspace whose document validates is listed `ok`;
// - a `ready` row whose document no longer validates is listed `invalid`
//   with its errors: reported, never used;
// - `importing`, `migrating` and `quarantined` workspaces are hidden: never
//   listed, so never shown or activated.
//
// `articleId` is empty (there is no article) and `updated` is the row's
// revision.

import type { ListWorkspaceArticlesResult, ReadWorkspaceArticleResult, WorkspaceArticleEntry } from '../../shared/workspaceArticle';
import type { WorkspaceRead } from './workspaceStore';

export function localWorkspaceEntries(reads: readonly WorkspaceRead[]): WorkspaceArticleEntry[] {
  const out: WorkspaceArticleEntry[] = [];
  for (const r of reads) {
    if (r.ok) {
      if (r.workspace.state !== 'ready') continue;
      out.push({ workspaceId: r.workspace.id, status: 'ok', articleId: '', updated: r.workspace.revision, document: r.workspace.document });
    } else {
      if (r.invalid.state !== 'ready') continue;
      out.push({
        workspaceId: r.invalid.id,
        status: 'invalid',
        articleId: '',
        errors: r.invalid.errors,
        message: `Workspace ${r.invalid.id} on this computer is not valid, so it is not used: ${r.invalid.errors.map((e) => e.message).join(' ')}`,
      });
    }
  }
  return out;
}

const UNREADABLE = 'The workspaces on this computer could not be read from its state database.';

/** The listing, or why it could not be read: a store that cannot be read never looks like no workspaces. */
export async function listLocalWorkspaces(list: (() => Promise<WorkspaceRead[]>) | null): Promise<ListWorkspaceArticlesResult> {
  if (!list) return { ok: false, reason: 'discovery-error', message: `${UNREADABLE} It is not open.` };
  try {
    return { ok: true, workspaces: localWorkspaceEntries(await list()) };
  } catch (err) {
    return { ok: false, reason: 'discovery-error', message: `${UNREADABLE} ${(err as Error).message}` };
  }
}

export async function readLocalWorkspace(list: (() => Promise<WorkspaceRead[]>) | null, workspaceId: string): Promise<ReadWorkspaceArticleResult> {
  const listed = await listLocalWorkspaces(list);
  if (!listed.ok) return listed;
  const entry = listed.workspaces.find((e) => e.workspaceId === workspaceId);
  return entry ? { ok: true, entry } : { ok: false, reason: 'not-found', message: `There is no workspace ${workspaceId} on this computer.` };
}
