// Workspace configuration types — shared between main and renderer.
// VermilianConfig is cached in userData/workspace-config.json (local, offline-safe)
// and synced to the _vermilian-config YouTrack Article (see services/articleConfig.ts).

import type { BoardIssueFields } from './fields';
export type { BoardIssueFields };

export interface WorkspaceFolder {
  id: string;
  name: string;
  order: number;
  parentId: string | null; // always null in MVP (nested folders deferred)
  projectIds: string[];
}

/** A Jira board chosen for a workspace (VERM-59). */
export interface WorkspaceJiraBoard {
  id: number;
  name: string;
}

export interface Workspace {
  id: string;
  name: string;
  order: number;
  folders: WorkspaceFolder[];
  // Read-only here: per-workspace Jira documents only (VERM-59). The rail
  // layout save writes folders alone and never this.
  jiraBoards?: WorkspaceJiraBoard[];
  // Read-only here too: status columns the Jira board hides (VERM-60).
  jiraHiddenStatuses?: string[];
  // Read-only here too: the workspace's prerequisite link types (VERM-96),
  // for the blocker states (VERM-98). Absent is the tracker's default; []
  // means no link type is a prerequisite.
  prerequisiteLinkTypes?: import('./issueLink').PrerequisiteLinkType[];
  // Read-only, per-workspace storage only: which tracker the workspace is on
  // ("youtrack|<server>" or "jira|<site>"), so a project is offered only to
  // workspaces on its own tracker (VERM-134). Never saved from the rail.
  backendKey?: string;
  // Read-only, Jira workspaces under per-workspace storage only: the
  // non-secret connection, so the new-workspace form can carry it forward
  // (VERM-215). Never saved from the rail; never holds a token.
  jiraConnection?: { siteUrl: string; email: string; credentialRef: string | null };
}

export interface VermilianConfig {
  version: 1;
  workspaces: Workspace[];
  activeWorkspaceId: string;
}

// YouTrack project as returned by /api/admin/projects.
export interface YouTrackProject {
  id: string;
  name: string;
  shortName: string;
}

// BoardIssueFields (the per-issue custom-field snapshot used by both the
// board and the detail panel) is now derived from FIELD_DEFS — see
// shared/fields.ts. notes and dateTimeEntered are null in the board query
// (not requested) and populated by the detail query.

// Native YouTrack Epic → Subtask issue-link metadata, resolved server-side in
// api/youtrack.ts (see rawToBoardIssue). Deliberately not a BoardIssueFields /
// FIELD_DEFS entry — this is issue-link data, not a custom field, and carries
// no `patchIssue` path (VERM-7: read-only Epic context).
export interface ParentEpic {
  id: string;
  idReadable: string;
  summary: string;
}

export interface BoardIssue {
  id: string;
  idReadable: string;
  summary: string;
  resolved: number | null; // epoch ms; null = unresolved
  fields: BoardIssueFields;
  parentEpic: ParentEpic | null;
  // This issue's own Type is "Epic" — read from the issue's Type custom
  // field server-side (main/api/youtrack.ts). An Epic is a container, never
  // itself a Choose-next candidate (VERM-7 review finding, 2026-09-16).
  isEpic: boolean;
  // What the status means, independent of its name. Set for Jira issues,
  // whose status names are per-project workflow names (VERM-31,
  // shared/jiraProjectSettings.ts); absent for YouTrack, whose shared status
  // vocabulary the board reads by name.
  statusRole?: StatusRole | null;
  // When the issue was last updated, epoch ms. Set for Jira issues (from
  // Jira's `updated`; null when Jira gave none or an unparseable one), so a
  // poll can tell which of two copies is newer (VERM-39, shared/jiraPoll.ts);
  // absent for YouTrack.
  updated?: number | null;
  // The assignee's display name, for Jira issues, whose fields.assignee is an
  // accountId (VERM-62); absent for YouTrack, whose assignee is a login.
  assigneeName?: string | null;
  // Its links to other tickets, provider-neutral (VERM-94, shared/issueLink.ts):
  // [] when the tracker answered with none; absent when they were not read
  // (Jira until VERM-95), which the blocker states treat as Unknown, never as
  // "no prerequisites".
  links?: import('./issueLink').IssueLink[];
  // Its single-value enum fields with the identity the tracker reports
  // (VERM-227, shared/affectedHost.ts). YouTrack only; absent when not read
  // (Jira), which the Runway shows as Unavailable or Not applicable, never
  // as an empty value.
  fieldRefs?: import('./affectedHost').IssueFieldRef[];
  // The tracker project the issue is in now, as the tracker itself reports it
  // (VERM-145): YouTrack's project(id, shortName, name), Jira's fields.project.
  // Absent when the read did not return it — never derived from the key's
  // prefix, which a moved issue no longer matches.
  trackerProject?: TrackerProjectRef;
}

/** A tracker project as the tracker reports it: YouTrack ID and short name, or Jira ID and key. */
export interface TrackerProjectRef {
  id: string;
  /** YouTrack short name, Jira project key. */
  key: string;
  name: string;
}

/** What a status means to Vermilian, whatever the workflow calls it. */
export type StatusRole = 'todo' | 'inProgress' | 'waiting' | 'blocked' | 'deferred' | 'done';

export interface IssueDetailProject {
  id: string;
  name: string;
  shortName: string;
}

export interface IssueDetail extends BoardIssue {
  project: IssueDetailProject;
}

/** Build a fresh config that places all known projects in a single default workspace. */
export function makeInitialConfig(projectIds: string[]): VermilianConfig {
  return {
    version: 1,
    workspaces: [
      {
        id: 'workspace-default',
        name: 'Workspace',
        order: 0,
        folders: [
          {
            id: 'folder-unassigned',
            name: 'Unassigned',
            order: 0,
            parentId: null,
            projectIds,
          },
        ],
      },
    ],
    activeWorkspaceId: 'workspace-default',
  };
}

/**
 * Narrow a project list to those whose name or short name contains `query`,
 * ignoring case and surrounding whitespace. A blank query returns the list
 * unchanged. Matches are ranked by short name (below); within a rank the
 * input order is kept, so a filtered picker otherwise follows the rail.
 */
export function filterProjects(projects: YouTrackProject[], query: string): YouTrackProject[] {
  const q = query.trim().toLowerCase();
  if (!q) return projects;
  // Ranked by short name (VERM-120): an exact key first, then keys that start
  // with the query, then any other name or key containing it. Without this,
  // typing "kevin" listed "Kevin - Personal data" and its siblings ahead of
  // the KEVIN project itself. Order within a rank is the input order.
  const rank = (p: YouTrackProject): number => {
    const key = p.shortName.toLowerCase();
    if (key === q) return 0;
    if (key.startsWith(q)) return 1;
    if (key.includes(q) || p.name.toLowerCase().includes(q)) return 2;
    return -1;
  };
  return projects
    .map((p, i) => ({ p, i, r: rank(p) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.p);
}

/** Return every project ID that appears in any folder across all workspaces. */
export function allAssignedProjectIds(config: VermilianConfig): Set<string> {
  const ids = new Set<string>();
  for (const ws of config.workspaces) {
    for (const folder of ws.folders) {
      for (const id of folder.projectIds) ids.add(id);
    }
  }
  return ids;
}

/**
 * Set the exact set of projects that belong to `workspaceId`.
 *
 * Without shared membership (the default), membership is exclusive — a
 * project lives in one workspace at a time — so every id in `projectIds` is
 * first stripped from all other workspaces. With `shared` (VERM-134: the
 * storage marker says shared project membership is on) no other workspace is
 * touched, so a project keeps every membership it already has. Ids
 * currently in the target but absent from `projectIds` are dropped from it and
 * become unassigned (they are never deleted from the config outright).
 *
 * A project already in the target keeps the folder it is in; only newly added
 * ids are appended to the first folder in display order, or to a fresh
 * `newFolderId` folder when the workspace has none (the empty-workspace case).
 */
export function setWorkspaceProjects(
  config: VermilianConfig,
  workspaceId: string,
  projectIds: readonly string[],
  newFolderId = 'folder-projects',
  options: { shared?: boolean } = {},
): VermilianConfig {
  const desired = new Set(projectIds);

  const workspaces = config.workspaces.map((ws) => {
    if (ws.id !== workspaceId && options.shared) return ws;
    if (ws.id !== workspaceId) {
      // Exclusive membership: give up anything the target now claims.
      return {
        ...ws,
        folders: ws.folders.map((f) => ({
          ...f,
          projectIds: f.projectIds.filter((id) => !desired.has(id)),
        })),
      };
    }

    // Target: drop deselected ids, leave everything else where the user put it.
    const folders = ws.folders.map((f) => ({
      ...f,
      projectIds: f.projectIds.filter((id) => desired.has(id)),
    }));
    const alreadyHere = new Set(folders.flatMap((f) => f.projectIds));
    const added = projectIds.filter((id) => !alreadyHere.has(id));
    if (added.length === 0) return { ...ws, folders };

    if (folders.length === 0) {
      return {
        ...ws,
        folders: [{
          id: newFolderId,
          name: 'Projects',
          order: 0,
          parentId: null,
          projectIds: [...added],
        }],
      };
    }

    const firstId = folders.slice().sort((a, b) => a.order - b.order)[0].id;
    return {
      ...ws,
      folders: folders.map((f) =>
        f.id === firstId ? { ...f, projectIds: [...f.projectIds, ...added] } : f,
      ),
    };
  });

  return { ...config, workspaces };
}

/**
 * Drop project ids that no longer exist (e.g. left behind by a YouTrack
 * rebuild, which reassigns project ids even when names/short names are
 * unchanged) from every folder. Self-heals a config that would otherwise
 * leave a folder — or an entire workspace, if it was the only folder —
 * permanently empty.
 */
export function pruneStaleProjectIds(
  config: VermilianConfig,
  liveProjectIds: ReadonlySet<string>,
): VermilianConfig {
  return {
    ...config,
    workspaces: config.workspaces.map((ws) => ({
      ...ws,
      folders: ws.folders.map((folder) => ({
        ...folder,
        projectIds: folder.projectIds.filter((id) => liveProjectIds.has(id)),
      })),
    })),
  };
}

// ─── Workspace-scoped project operations (VERM-134) ─────────────────────────
//
// Every operation names the workspace it changes and leaves every other
// workspace exactly as it was. Folder IDs are unique only within a workspace
// (a default "folder-projects" can exist in several), so a folder is always
// looked up inside its workspace, never across the whole layout.

function mapWorkspace(config: VermilianConfig, workspaceId: string, edit: (ws: Workspace) => Workspace): VermilianConfig {
  return { ...config, workspaces: config.workspaces.map((ws) => (ws.id === workspaceId ? edit(ws) : ws)) };
}

/** Whether `workspaceId` holds `projectId` in any of its folders. */
export function workspaceHasProject(config: VermilianConfig, workspaceId: string, projectId: string): boolean {
  return config.workspaces.some((ws) => ws.id === workspaceId && ws.folders.some((f) => f.projectIds.includes(projectId)));
}

/** The workspaces that hold `projectId`, in rail order. */
export function workspacesHoldingProject(config: VermilianConfig, projectId: string): Workspace[] {
  return config.workspaces
    .filter((ws) => ws.folders.some((f) => f.projectIds.includes(projectId)))
    .sort((a, b) => a.order - b.order);
}

/**
 * Add `projectId` to `workspaceId` (its first folder, or a new "Projects"
 * folder), keeping it wherever else it already is. Already there: unchanged.
 */
export function addProjectToWorkspace(
  config: VermilianConfig,
  workspaceId: string,
  projectId: string,
  newFolderId = 'folder-projects',
): VermilianConfig {
  if (workspaceHasProject(config, workspaceId, projectId)) return config;
  return mapWorkspace(config, workspaceId, (ws) => {
    if (ws.folders.length === 0) {
      return { ...ws, folders: [{ id: newFolderId, name: 'Projects', order: 0, parentId: null, projectIds: [projectId] }] };
    }
    const firstId = ws.folders.slice().sort((a, b) => a.order - b.order)[0].id;
    return { ...ws, folders: ws.folders.map((f) => (f.id === firstId ? { ...f, projectIds: [...f.projectIds, projectId] } : f)) };
  });
}

/** Remove `projectId` from `workspaceId` only; every other membership stays. */
export function removeProjectFromWorkspace(config: VermilianConfig, workspaceId: string, projectId: string): VermilianConfig {
  return mapWorkspace(config, workspaceId, (ws) => ({
    ...ws,
    folders: ws.folders.map((f) => ({ ...f, projectIds: f.projectIds.filter((id) => id !== projectId) })),
  }));
}

/**
 * Move `projectId` into `targetWorkspaceId`, out of every other workspace —
 * the exclusive behaviour, kept for when shared membership is off.
 */
export function moveProjectToWorkspace(
  config: VermilianConfig,
  projectId: string,
  targetWorkspaceId: string,
  newFolderId = 'folder-projects',
): VermilianConfig {
  let next = config;
  for (const ws of config.workspaces) {
    if (ws.id !== targetWorkspaceId) next = removeProjectFromWorkspace(next, ws.id, projectId);
  }
  return addProjectToWorkspace(next, targetWorkspaceId, projectId, newFolderId);
}

/** Move `projectId` to another folder of the same workspace. */
export function moveProjectToFolder(
  config: VermilianConfig,
  workspaceId: string,
  projectId: string,
  targetFolderId: string,
): VermilianConfig {
  return mapWorkspace(config, workspaceId, (ws) => {
    if (!ws.folders.some((f) => f.id === targetFolderId)) return ws;
    return {
      ...ws,
      folders: ws.folders.map((f) => {
        const rest = f.projectIds.filter((id) => id !== projectId);
        return f.id === targetFolderId ? { ...f, projectIds: [...rest, projectId] } : { ...f, projectIds: rest };
      }),
    };
  });
}

/** Reorder within one folder of one workspace. */
export function reorderProjectInFolder(
  config: VermilianConfig,
  workspaceId: string,
  folderId: string,
  fromIndex: number,
  toIndex: number,
): VermilianConfig {
  return mapWorkspace(config, workspaceId, (ws) => ({
    ...ws,
    folders: ws.folders.map((f) => {
      if (f.id !== folderId) return f;
      const ids = f.projectIds.slice();
      const [moved] = ids.splice(fromIndex, 1);
      if (moved === undefined) return f;
      ids.splice(toIndex, 0, moved);
      return { ...f, projectIds: ids };
    }),
  }));
}

export function renameFolder(config: VermilianConfig, workspaceId: string, folderId: string, name: string): VermilianConfig {
  return mapWorkspace(config, workspaceId, (ws) => ({
    ...ws,
    folders: ws.folders.map((f) => (f.id === folderId ? { ...f, name } : f)),
  }));
}

/** Delete one folder of one workspace; its projects leave that workspace only. */
export function deleteFolder(config: VermilianConfig, workspaceId: string, folderId: string): VermilianConfig {
  return mapWorkspace(config, workspaceId, (ws) => ({ ...ws, folders: ws.folders.filter((f) => f.id !== folderId) }));
}
