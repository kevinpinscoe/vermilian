import { describe, expect, it } from 'vitest';
import type { VermilianConfig } from './workspace';
import { layoutRenameRefusal, workspaceNameKey, workspaceNameRefusal } from './workspaceName';

const layout = (...names: Array<[string, string]>): VermilianConfig => ({
  version: 1,
  activeWorkspaceId: names[0]?.[0] ?? '',
  workspaces: names.map(([id, name], order) => ({ id, name, order, folders: [] })),
});

describe('workspaceNameRefusal (VERM-283)', () => {
  it('accepts a new name', () => {
    expect(workspaceNameRefusal('Budget', ['Personal', 'Work'])).toBeNull();
  });

  it('refuses an empty or whitespace-only name', () => {
    expect(workspaceNameRefusal('', [])).toMatch(/cannot be empty/);
    expect(workspaceNameRefusal('  \t ', [])).toMatch(/cannot be empty/);
  });

  it('refuses a name another workspace already has, whatever its case or surrounding spaces', () => {
    expect(workspaceNameRefusal('work', ['Personal', 'Work'])).toBe('Another workspace is already named "Work". Choose a different name. Nothing was saved.');
    expect(workspaceNameRefusal('  WORK ', ['Work'])).toMatch(/already named "Work"/);
  });

  it('treats composed and decomposed accents as the same name', () => {
    expect(workspaceNameKey('Caf\u00e9')).toBe(workspaceNameKey('Cafe\u0301'));
    expect(workspaceNameRefusal('Cafe\u0301', ['Caf\u00e9'])).not.toBeNull();
  });
});

describe('layoutRenameRefusal (VERM-283)', () => {
  const base = layout(['ws-a', 'Alpha'], ['ws-b', 'Beta']);

  it('checks only workspaces whose name changed', () => {
    expect(layoutRenameRefusal(base, base)).toBeNull();
    expect(layoutRenameRefusal(layout(['ws-a', 'Gamma'], ['ws-b', 'Beta']), base)).toBeNull();
    expect(layoutRenameRefusal(layout(['ws-a', 'beta'], ['ws-b', 'Beta']), base)).toMatch(/already named "Beta"/);
  });

  it('refuses a name with surrounding spaces, and an empty one', () => {
    expect(layoutRenameRefusal(layout(['ws-a', ' Gamma'], ['ws-b', 'Beta']), base)).toMatch(/start or end with spaces/);
    expect(layoutRenameRefusal(layout(['ws-a', ''], ['ws-b', 'Beta']), base)).toMatch(/cannot be empty/);
  });

  it('checks the names storage holds now, but never against the workspace itself', () => {
    const stored = new Map([['ws-a', 'Alpha'], ['ws-b', 'Beta'], ['ws-c', 'Gamma']]);
    expect(layoutRenameRefusal(layout(['ws-a', 'Gamma'], ['ws-b', 'Beta']), base, stored)).toMatch(/already named "Gamma"/);
    expect(layoutRenameRefusal(layout(['ws-a', 'ALPHA'], ['ws-b', 'Beta']), base, stored)).toBeNull();
  });

  it('needs the layout the edit was made from', () => {
    expect(layoutRenameRefusal(layout(['ws-a', 'Beta'], ['ws-b', 'Beta']), null)).toBeNull();
  });
});
