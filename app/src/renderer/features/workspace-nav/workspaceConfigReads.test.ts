import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { VermilianConfig } from '../../../shared/workspace';
import { makeInitialConfig } from '../../../shared/workspace';
import { UNSAVED_DEFAULT_QUERY_KEY, WORKSPACE_CONFIG_QUERY_KEY, countSave, readWorkspaceConfig } from './api';

// VERM-161: a layout read answered from before a pending save.
const shown = makeInitialConfig(['0-1']);
const other: VermilianConfig = makeInitialConfig(['0-2']);
function client(layout: VermilianConfig | 'nothing' = shown): QueryClient {
  const qc = new QueryClient();
  if (layout !== 'nothing') qc.setQueryData(WORKSPACE_CONFIG_QUERY_KEY, layout);
  return qc;
}

describe('readWorkspaceConfig', () => {
  it('keeps the layout shown while its save is pending, for an empty and for a stale answer', async () => {
    const qc = client();
    countSave(qc, 1);
    expect(await readWorkspaceConfig(qc, async () => null)).toBe(shown);
    expect(await readWorkspaceConfig(qc, async () => other)).toBe(shown);
  });

  it('keeps it for a save that began while the read was on its way', async () => {
    const qc = client('nothing');
    const answer = readWorkspaceConfig(qc, async () => {
      countSave(qc, 1);
      qc.setQueryData(WORKSPACE_CONFIG_QUERY_KEY, shown);
      return null;
    });
    expect(await answer).toBe(shown);
  });

  it('believes the answer once the last pending save has ended', async () => {
    const qc = client();
    countSave(qc, 1);
    countSave(qc, 1);
    countSave(qc, -1);
    expect(await readWorkspaceConfig(qc, async () => other)).toBe(shown);
    countSave(qc, -1);
    expect(await readWorkspaceConfig(qc, async () => other)).toBe(other);
    expect(await readWorkspaceConfig(qc, async () => null)).toBeNull();
  });

  it('believes the first answer when nothing is shown yet, also during a save', async () => {
    const qc = client('nothing');
    countSave(qc, 1);
    expect(await readWorkspaceConfig(qc, async () => null)).toBeNull();
  });

  it('keeps an unsaved first layout against an empty answer, but a stored layout replaces it', async () => {
    const qc = client();
    qc.setQueryData(UNSAVED_DEFAULT_QUERY_KEY, true);
    expect(await readWorkspaceConfig(qc, async () => null)).toBe(shown);
    expect(await readWorkspaceConfig(qc, async () => other)).toBe(other);
    expect(qc.getQueryData(UNSAVED_DEFAULT_QUERY_KEY)).toBe(false);
  });

  it('one client never affects another', async () => {
    const a = client();
    const b = client();
    countSave(a, 1);
    expect(await readWorkspaceConfig(b, async () => null)).toBeNull();
  });
});
