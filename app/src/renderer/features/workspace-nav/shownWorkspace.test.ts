import { describe, expect, it } from 'vitest';
import type { VermilianConfig, Workspace } from '../../../shared/workspace';
import { openedForAnotherWorkspace, shownWorkspace } from './shownWorkspace';

const ws = (id: string, order: number): Workspace => ({ id, name: id.toUpperCase(), order, folders: [] });
const layout = (activeWorkspaceId: string): VermilianConfig => ({ version: 1, workspaces: [ws('a', 0), ws('b', 1)], activeWorkspaceId });

describe('shownWorkspace (VERM-268)', () => {
  it('is the active workspace once known, whatever the layout names', () => {
    expect(shownWorkspace(layout('a'), 'b')?.id).toBe('b');
  });
  it('is the workspace the layout names while the active one is not known, not the first', () => {
    expect(shownWorkspace(layout('b'), '')?.id).toBe('b');
  });
  it('is the first when neither names one that exists', () => {
    expect(shownWorkspace(layout(''), '')?.id).toBe('a');
    expect(shownWorkspace(layout('gone'), '')?.id).toBe('a');
    expect(shownWorkspace(layout('b'), 'gone')?.id).toBe('a');
  });
  it('is nothing without a layout', () => {
    expect(shownWorkspace(null, 'a')).toBeUndefined();
    expect(shownWorkspace(undefined, '')).toBeUndefined();
  });
});

describe('openedForAnotherWorkspace (VERM-268)', () => {
  it('refuses only when another workspace is shown and trackers can differ', () => {
    expect(openedForAnotherWorkspace(ws('a', 0), ws('a', 0), false)).toBeNull();
    expect(openedForAnotherWorkspace(ws('a', 0), ws('b', 1), true)).toBeNull();
    const says = openedForAnotherWorkspace(ws('a', 0), ws('b', 1), false);
    expect(says).toContain('“A”');
    expect(says).toContain('“B”');
  });
});
