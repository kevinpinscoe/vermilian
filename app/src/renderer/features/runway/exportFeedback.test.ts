import { describe, expect, it } from 'vitest';
import { exportFeedback, knownTickets } from './exportFeedback';
import { runwayExportFileName } from '../../../shared/runwayMarkdownExport';

describe('exportFeedback (VERM-279)', () => {
  it('success: the path, the counts and what the format leaves out', () => {
    const f = exportFeedback({
      ok: true,
      canceled: false,
      path: '/home/someone/Documents/Reader-runway-20261219-101500.md',
      workspaceName: 'Reader',
      source: 'configuration',
      counts: { tickets: 3, sections: 1, notes: 0 },
      omitted: ['tracker-priority', 'tracker-dependencies', 'project-associations'],
      issues: [{ code: 'ticket-without-link', position: 2, itemId: 'yt:2-45', written: 'stored-id', message: 'Row 2 (yt:2-45) is written as its stored ID.' }],
      exceedsImportLimit: false,
    });
    expect(f).toEqual({
      kind: 'success',
      title: 'Runway exported as Markdown',
      text: '3 tickets, 1 section and 0 notes written to /home/someone/Documents/Reader-runway-20261219-101500.md',
      details: [
        'Not included, because the Runway Markdown format has no place for them: tracker priority, tracker dependencies and blockers and workspace project associations.',
        'Row 2 (yt:2-45) is written as its stored ID.',
      ],
    });
  });

  it('written without the workspace configuration: says where the name and links came from, once', () => {
    const at = (source: 'session' | 'local', workspaceName: string) =>
      exportFeedback({
        ok: true,
        canceled: false,
        path: '/tmp/x.md',
        workspaceName,
        source,
        counts: { tickets: 1, sections: 0, notes: 0 },
        omitted: [],
        issues: [
          { code: 'ticket-without-link', position: 1, itemId: 'yt:READ-1', written: 'key', message: 'key message' },
          { code: 'ticket-without-link', position: 2, itemId: 'yt:2-45', written: 'stored-id', message: 'stored-id message' },
        ],
        exceedsImportLimit: false,
      });
    expect(at('session', 'Reader')).toMatchObject({ details: [expect.stringMatching(/could not be read.*“Reader”.*earlier in this session/), 'key message', 'stored-id message'] });
    expect(at('local', 'Reader')).toMatchObject({ details: [expect.stringMatching(/keys without links.*“Reader”, the name last saved on this computer/), 'stored-id message'] });
    expect(at('local', '')).toMatchObject({ details: [expect.stringMatching(/“Runway”, because the workspace’s name is not known here/), 'stored-id message'] });
  });

  it('a cancelled Save As says nothing; a failure says why', () => {
    expect(exportFeedback({ ok: true, canceled: true })).toBeNull();
    expect(exportFeedback({ ok: false, code: 'write-failed', error: 'x.md was not written: permission denied.' })).toEqual({
      kind: 'failure',
      title: 'The Runway was not exported',
      text: 'x.md was not written: permission denied.',
    });
  });

  it('known ticket details come only from reads already made, and none when the tracker could not be read', () => {
    expect(knownTickets(undefined)).toEqual({});
    expect(knownTickets({ ok: false, code: 'refresh-failed', error: 'down' })).toEqual({});
    const issue = (summary: string, resolved: number | null) => ({ summary, resolved }) as never;
    expect(
      knownTickets({
        ok: true,
        tickets: [
          { itemId: 'yt:A-1', state: 'resolved', issue: issue('One', null) },
          { itemId: 'yt:A-2', state: 'resolved', issue: issue('Two', 1) },
          { itemId: 'yt:A-3', state: 'missing' },
        ],
      }),
    ).toEqual({ 'yt:A-1': { summary: 'One', resolved: false }, 'yt:A-2': { summary: 'Two', resolved: true } });
  });
});

describe('runwayExportFileName', () => {
  const at = new Date(2026, 11, 9, 7, 5, 3);
  it('is <workspace>-runway-YYYYMMDD-HHMMSS.md in local time', () => {
    expect(runwayExportFileName('Reader', at)).toBe('Reader-runway-20261209-070503.md');
  });
  it('makes the name safe for any filesystem', () => {
    expect(runwayExportFileName('  Home / Work: "Q1"*?  ', at)).toBe('Home-Work-Q1-runway-20261209-070503.md');
    expect(runwayExportFileName('Ünïcødé ✨ plans', at)).toBe('Ünïcødé-plans-runway-20261209-070503.md');
    expect(runwayExportFileName('../..', at)).toBe('workspace-runway-20261209-070503.md');
    expect(runwayExportFileName('x'.repeat(200), at)).toBe(`${'x'.repeat(80)}-runway-20261209-070503.md`);
  });
});
