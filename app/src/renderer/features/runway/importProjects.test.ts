// The preview's project controls (VERM-148, VERM-133): availability, defaults,
// per-project selection, warnings, the summary count, the plan's projects and
// the recovery lines. Synthetic keys, names and hosts only.

import { describe, expect, it } from 'vitest';
import { parseRunwaySchedule } from '../../../shared/runwaySchedule';
import type { RunwayImportCandidateMatch, RunwayImportMatchArgs, RunwayImportMatchResult } from '../../../shared/runwayImport';
import { createImportSession, type ImportSession } from './importCorrections';
import type { ImportWorkspaceOption } from './importPreview';
import {
  NEW_WORKSPACE_REASON,
  STORAGE_REASON,
  groupProjects,
  planProjects,
  projectsSummary,
  recoveryLine,
  type ProjectChoices,
} from './importProjects';

const WS: ImportWorkspaceOption[] = [
  { id: 'ws-active', name: 'Inbox' },
  { id: 'ws-reader', name: 'Reader App' },
];

const PROJECT: Record<string, { id: string; key: string; name: string } | undefined> = {
  READ: { id: '0-1', key: 'READ', name: 'Reader' },
  SYNC: { id: '0-2', key: 'SYNC', name: 'Sync' },
  // NOPROJ tickets verify, but the tracker does not say their project.
};

const keyOf = (text: string) => /([A-Z][A-Z0-9_]*-\d+)$/.exec(text)?.[1] ?? text;

function fakeMatch(args: RunwayImportMatchArgs): RunwayImportMatchResult {
  return {
    ok: true,
    groups: args.groups.map((g) => ({
      groupKey: g.groupKey,
      workspaceId: g.workspaceId,
      ok: true as const,
      connectionKey: `conn:${g.workspaceId}`,
      candidates: g.candidates.map((c): RunwayImportCandidateMatch => {
        const key = keyOf(c.text);
        if (key.startsWith('GONE-')) return { ...c, status: 'unmatched', code: 'missing', message: 'Ticket missing.' };
        const project = PROJECT[key.split('-')[0]];
        return { ...c, status: 'matched', ticket: { issueId: `yt:${key}`, key, summary: key, ...(project ? { project } : {}) } };
      }),
    })),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
function open(md: string, active = 'ws-reader') {
  const session = createImportSession(parseRunwaySchedule(md), active, (args) => Promise.resolve(fakeMatch(args)), () => undefined);
  session.setWorkspaces({ state: 'ready', workspaces: WS });
  return session;
}
const st = (s: ImportSession) => ({ groups: s.state().groups ?? [], checks: s.state().checks });

// One group, mapped to the existing Reader App workspace, which holds READ (0-1).
const FILE = '## Reader App\n- READ-12\n- READ-14\n- SYNC-3\n- NOPROJ-1\n- GONE-1';

describe('groupProjects (VERM-148)', () => {
  it('an existing workspace: off by default, every verified project listed with its tickets and membership, warnings for the rest', async () => {
    const s = open(FILE);
    await flush();
    const { groups, checks } = st(s);
    const v = groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', {});
    expect(v).not.toBeNull();
    if (!v) return;
    expect(v.availability).toEqual({ available: true });
    expect(v.on).toBe(false);
    expect(v.projects.map((p) => [p.key, p.tickets, p.inWorkspace, p.selected, p.selectable])).toEqual([
      ['READ', 2, true, false, false],
      // Off: listed, not selected, not selectable until the option is turned on.
      ['SYNC', 1, false, false, false],
    ]);
    expect(v.unverified.map((u) => [u.text, u.reason])).toEqual([
      ['NOPROJ-1', 'no-project'],
      ['GONE-1', 'unmatched'],
    ]);
    // Off: nothing to add.
    expect(v.toAdd).toEqual([]);
  });

  it('turned on: every verified project the workspace lacks is selected; each can be deselected on its own', async () => {
    const s = open(FILE);
    await flush();
    const { groups, checks } = st(s);
    const on: ProjectChoices = { g0: { on: true } };
    expect(groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', on)?.toAdd).toEqual(['0-2']);
    const off: ProjectChoices = { g0: { on: true, deselected: ['0-2'] } };
    const v = groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', off);
    expect(v?.projects.find((p) => p.key === 'SYNC')?.selected).toBe(false);
    expect(v?.toAdd).toEqual([]);
  });

  it('under legacy or per-workspace storage the option is disabled with the reason; the import itself is unchanged', async () => {
    const s = open(FILE);
    await flush();
    const { groups, checks } = st(s);
    for (const storage of ['legacy', 'per-workspace'] as const) {
      const v = groupProjects(groups[0], checks.g0, null, storage, { g0: { on: true } });
      expect(v?.availability).toEqual({ available: false, reason: STORAGE_REASON });
      expect(v?.on).toBe(false);
      expect(v?.toAdd).toEqual([]);
    }
  });

  it('a new workspace: on by default as approved, but refused with a clear reason (a workspace cannot be created on this computer yet)', async () => {
    const s = open('## Brand new\n- SYNC-3');
    await flush();
    const { groups, checks } = st(s);
    expect(groups[0].target.kind).toBe('new');
    const v = groupProjects(groups[0], checks.g0, null, 'machine-local', {});
    expect(v?.availability).toEqual({ available: false, reason: NEW_WORKSPACE_REASON });
    expect(v?.toAdd).toEqual([]);
  });

  it('membership not read yet: nothing is counted as to add, and the group says it is waiting', async () => {
    const s = open(FILE);
    await flush();
    const { groups, checks } = st(s);
    const v = groupProjects(groups[0], checks.g0, null, 'machine-local', { g0: { on: true } });
    expect(v?.membershipPending).toBe(true);
    expect(v?.toAdd).toEqual([]);
  });

  it('not checked yet: no view', async () => {
    const s = open(FILE);
    const { groups, checks } = st(s);
    expect(groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', {})).toBeNull();
  });
});

describe('summary, plan and recovery (VERM-148)', () => {
  it('the summary counts the projects to add; the plan carries only those', async () => {
    const s = open(FILE);
    await flush();
    const { groups, checks } = st(s);
    const v = groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', { g0: { on: true } });
    expect(projectsSummary({ g0: v })).toBe('1 project to add');
    expect(projectsSummary({ g0: groupProjects(groups[0], checks.g0, [], 'machine-local', { g0: { on: true } }) })).toBe('2 projects to add');
    expect(projectsSummary({ g0: groupProjects(groups[0], checks.g0, ['0-1'], 'machine-local', {}) })).toBeNull();
    expect(planProjects({ g0: v, g1: null })).toEqual({ g0: ['0-2'] });
  });

  it('a recovery line names the workspace, the operation and what can be done', () => {
    expect(
      recoveryLine({ operationId: 'op-1', status: 'applied-unverified', workspaces: ['ws-reader'], complete: false, discard: true, conflicts: 0 }, WS),
    ).toBe('An import with projects into Reader App did not finish (operation op-1, applied-unverified). It is not complete. Discard removes only what it added.');
    expect(
      recoveryLine({ operationId: 'op-2', status: 'applied-unverified', workspaces: ['ws-x'], complete: true, discard: false, conflicts: 2 }, WS),
    ).toBe('An import with projects into ws-x did not finish (operation op-2, applied-unverified). It is not complete. 2 items were changed since; they are never overwritten.');
  });
});
