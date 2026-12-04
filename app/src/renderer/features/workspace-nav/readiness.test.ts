import { describe, expect, it } from 'vitest';
import { makeInitialConfig } from '../../../shared/workspace';
import { workspaceReady, type WorkspaceReadinessInput } from './readiness';

const layout = makeInitialConfig(['0-1', '0-2']);

function input(over: Partial<WorkspaceReadinessInput> = {}): WorkspaceReadinessInput {
  return {
    active: { workspaceId: 'workspace-default', tentative: false },
    config: layout,
    savesInFlight: 0,
    unsavedDefault: false,
    ...over,
  };
}

describe('workspaceReady (VERM-191)', () => {
  it('is ready when the stored layout holds the workspace the main process settled on', () => {
    expect(workspaceReady(input())).toBe(true);
  });

  it('is not ready while the first-launch layout is shown but the main process has no workspace yet', () => {
    // The race behind both e2e failures: the rail renders the optimistic
    // layout, and getActiveWorkspace() still answers ''.
    expect(workspaceReady(input({ active: { workspaceId: '', tentative: false }, savesInFlight: 1 }))).toBe(false);
    expect(workspaceReady(input({ active: { workspaceId: '', tentative: false } }))).toBe(false);
  });

  it('is not ready while a layout save is in flight', () => {
    expect(workspaceReady(input({ savesInFlight: 1 }))).toBe(false);
  });

  it('is not ready while the first-launch layout could not be stored', () => {
    expect(workspaceReady(input({ unsavedDefault: true }))).toBe(false);
  });

  it('is not ready before either answer has arrived', () => {
    expect(workspaceReady(input({ active: undefined }))).toBe(false);
    expect(workspaceReady(input({ config: undefined }))).toBe(false);
    expect(workspaceReady(input({ config: null }))).toBe(false);
  });

  it('is not ready on a tentative answer', () => {
    expect(workspaceReady(input({ active: { workspaceId: 'workspace-default', tentative: true } }))).toBe(false);
  });

  it('is not ready when the settled workspace is not in the layout shown', () => {
    expect(workspaceReady(input({ active: { workspaceId: 'workspace-other', tentative: false } }))).toBe(false);
  });
});
