import { describe, expect, it } from 'vitest';
import type { VermilianConfig, Workspace } from '../../../shared/workspace';
import { deleteRouteFor, layoutWithoutWorkspace } from './workspaceDelete';

const ws = (id: string, order: number, projectIds: string[] = []): Workspace => ({
  id, name: id, order, folders: [{ id: `f-${id}`, name: 'Projects', order: 0, parentId: null, projectIds }],
});

const layout = (activeWorkspaceId: string): VermilianConfig => ({
  version: 1,
  workspaces: [ws('ws-b', 1), ws('ws-a', 0, ['0-1']), ws('ws-empty', 2)],
  activeWorkspaceId,
});

describe('Deleting a workspace (VERM-282)', () => {
  it('sends the delete through the delete operation under every document storage', () => {
    expect(deleteRouteFor('per-workspace')).toBe('delete-operation');
    expect(deleteRouteFor('machine-local')).toBe('delete-operation');
    expect(deleteRouteFor('legacy')).toBe('layout');
  });

  it('removes a deleted empty workspace from the layout shown and keeps the others as they were', () => {
    const before = layout('ws-a');
    const after = layoutWithoutWorkspace(before, 'ws-empty');
    expect(after?.workspaces.map((w) => w.id)).toEqual(['ws-b', 'ws-a']);
    expect(after?.workspaces).toEqual(before.workspaces.filter((w) => w.id !== 'ws-empty'));
    expect(after?.activeWorkspaceId).toBe('ws-a');
    // The layout it was made from is untouched (React Query keeps it as `previous`).
    expect(before.workspaces).toHaveLength(3);
  });

  it('moves the active workspace to the first remaining one by order when the active one is deleted', () => {
    expect(layoutWithoutWorkspace(layout('ws-empty'), 'ws-empty')?.activeWorkspaceId).toBe('ws-a');
  });

  it('leaves a layout without that workspace as it is, and shows nothing when nothing is shown', () => {
    const before = layout('ws-a');
    expect(layoutWithoutWorkspace(before, 'ws-gone')).toBe(before);
    expect(layoutWithoutWorkspace(null, 'ws-a')).toBeNull();
    expect(layoutWithoutWorkspace(undefined, 'ws-a')).toBeNull();
  });

  it('can remove the last workspace shown', () => {
    const one: VermilianConfig = { version: 1, workspaces: [ws('ws-only', 0)], activeWorkspaceId: 'ws-only' };
    expect(layoutWithoutWorkspace(one, 'ws-only')).toEqual({ version: 1, workspaces: [], activeWorkspaceId: '' });
  });
});
