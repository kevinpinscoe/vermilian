// Shared project membership (VERM-134): every operation changes the workspace
// it names and leaves every other workspace exactly as it was.
import { describe, expect, it } from 'vitest';
import {
  addProjectToWorkspace,
  deleteFolder,
  moveProjectToFolder,
  moveProjectToWorkspace,
  removeProjectFromWorkspace,
  renameFolder,
  reorderProjectInFolder,
  setWorkspaceProjects,
  workspaceHasProject,
  workspacesHoldingProject,
  type VermilianConfig,
} from './workspace';

// Fictional values. Both workspaces have a folder called "folder-projects", as
// two workspaces created by the picker do: folder IDs repeat across workspaces.
const config = (): VermilianConfig => ({
  version: 1,
  activeWorkspaceId: 'ws-reader',
  workspaces: [
    {
      id: 'ws-reader', name: 'Reader-Oksskolten', order: 0,
      folders: [
        { id: 'folder-projects', name: 'Projects', order: 0, parentId: null, projectIds: ['0-PKM', '0-A'] },
        { id: 'folder-later', name: 'Later', order: 1, parentId: null, projectIds: ['0-B'] },
      ],
    },
    {
      id: 'ws-allread', name: 'Reader all-read button', order: 1,
      folders: [{ id: 'folder-projects', name: 'Projects', order: 0, parentId: null, projectIds: ['0-C'] }],
    },
    { id: 'ws-empty', name: 'Empty', order: 2, folders: [] },
  ],
});
const ids = (c: VermilianConfig, ws: string) => c.workspaces.find((w) => w.id === ws)!.folders.flatMap((f) => f.projectIds);
const other = (c: VermilianConfig, but: string) => c.workspaces.filter((w) => w.id !== but);

describe('adding a project to a second workspace', () => {
  it('keeps its existing membership (the PKM case)', () => {
    const c = addProjectToWorkspace(config(), 'ws-allread', '0-PKM');
    expect(ids(c, 'ws-reader')).toEqual(['0-PKM', '0-A', '0-B']);
    expect(ids(c, 'ws-allread')).toEqual(['0-C', '0-PKM']);
    expect(workspacesHoldingProject(c, '0-PKM').map((w) => w.name)).toEqual(['Reader-Oksskolten', 'Reader all-read button']);
  });

  it('creates a Projects folder in an empty workspace', () => {
    const c = addProjectToWorkspace(config(), 'ws-empty', '0-PKM', 'folder-new');
    expect(c.workspaces[2].folders).toEqual([{ id: 'folder-new', name: 'Projects', order: 0, parentId: null, projectIds: ['0-PKM'] }]);
    expect(workspaceHasProject(c, 'ws-reader', '0-PKM')).toBe(true);
  });

  it('is a no-op when already there', () => {
    const before = config();
    expect(addProjectToWorkspace(before, 'ws-reader', '0-PKM')).toBe(before);
  });

  it('through Add projects (setWorkspaceProjects, shared) moves nothing', () => {
    const c = setWorkspaceProjects(config(), 'ws-allread', ['0-C', '0-PKM', '0-A'], 'folder-x', { shared: true });
    expect(ids(c, 'ws-allread')).toEqual(['0-C', '0-PKM', '0-A']);
    expect(ids(c, 'ws-reader')).toEqual(['0-PKM', '0-A', '0-B']);
  });

  it('without shared membership Add projects still moves (exclusive, unchanged)', () => {
    const c = setWorkspaceProjects(config(), 'ws-allread', ['0-C', '0-PKM'], 'folder-x');
    expect(ids(c, 'ws-reader')).toEqual(['0-A', '0-B']);
    expect(ids(c, 'ws-allread')).toEqual(['0-C', '0-PKM']);
  });
});

describe('removing a project from one workspace', () => {
  const shared = () => addProjectToWorkspace(config(), 'ws-allread', '0-PKM');

  it('keeps its other memberships', () => {
    const c = removeProjectFromWorkspace(shared(), 'ws-reader', '0-PKM');
    expect(ids(c, 'ws-reader')).toEqual(['0-A', '0-B']);
    expect(ids(c, 'ws-allread')).toEqual(['0-C', '0-PKM']);
  });

  it('through Add projects (unchecking, shared) leaves the other workspace alone', () => {
    const c = setWorkspaceProjects(shared(), 'ws-allread', ['0-C'], 'folder-x', { shared: true });
    expect(ids(c, 'ws-allread')).toEqual(['0-C']);
    expect(ids(c, 'ws-reader')).toEqual(['0-PKM', '0-A', '0-B']);
  });
});

describe('folder operations name their workspace', () => {
  const shared = () => addProjectToWorkspace(config(), 'ws-allread', '0-PKM');

  it('moving to a folder in one workspace does not remove the project from another', () => {
    const c = moveProjectToFolder(shared(), 'ws-reader', '0-PKM', 'folder-later');
    expect(c.workspaces[0].folders.map((f) => f.projectIds)).toEqual([['0-A'], ['0-B', '0-PKM']]);
    expect(ids(c, 'ws-allread')).toEqual(['0-C', '0-PKM']);
  });

  it('an unknown folder changes nothing', () => {
    const before = shared();
    expect(moveProjectToFolder(before, 'ws-allread', '0-PKM', 'folder-later')).toEqual(before);
  });

  it('reorder, rename and delete touch only that workspace, though the folder ID repeats', () => {
    const base = shared();
    const r = reorderProjectInFolder(base, 'ws-allread', 'folder-projects', 1, 0);
    expect(ids(r, 'ws-allread')).toEqual(['0-PKM', '0-C']);
    expect(other(r, 'ws-allread')).toEqual(other(base, 'ws-allread'));

    const n = renameFolder(base, 'ws-allread', 'folder-projects', 'Reading');
    expect(n.workspaces[1].folders[0].name).toBe('Reading');
    expect(n.workspaces[0].folders[0].name).toBe('Projects');

    const d = deleteFolder(base, 'ws-allread', 'folder-projects');
    expect(d.workspaces[1].folders).toEqual([]);
    expect(ids(d, 'ws-reader')).toEqual(['0-PKM', '0-A', '0-B']);
  });
});

describe('moving (shared membership off)', () => {
  it('moves out of every other workspace', () => {
    const c = moveProjectToWorkspace(addProjectToWorkspace(config(), 'ws-allread', '0-PKM'), '0-PKM', 'ws-empty', 'folder-n');
    expect(workspacesHoldingProject(c, '0-PKM').map((w) => w.id)).toEqual(['ws-empty']);
  });
});
