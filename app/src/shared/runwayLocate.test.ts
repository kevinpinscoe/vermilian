import { describe, expect, it } from 'vitest';
import type { RunwayItem } from './runwayItem';
import {
  locateOnRunways,
  parseRunwayLocateQuery,
  runwayLocationText,
  sanitiseRunwayLocateTicket,
  sectionsAbove,
  type RunwayLocateInput,
  type RunwayLocateTicket,
  type RunwayLocateWorkspace,
} from './runwayLocate';

type Spec = [kind: 'issue' | 'section' | 'note', idOrText: string, depth?: number];

/** Rows as the store lists them: positions 1..N, Runway # counting tickets only. */
function rows(workspaceId: string, specs: Spec[]): RunwayItem[] {
  let n = 0;
  return specs.map(([kind, v, depth = 0], i) => ({
    workspaceId,
    itemId: kind === 'issue' ? v : `${kind === 'section' ? 'sec' : 'note'}:${i}`,
    kind,
    position: i + 1,
    runwayNumber: kind === 'issue' ? ++n : null,
    depth,
    text: kind === 'issue' ? null : v,
    addedAt: '2026-12-19T00:00:00Z',
    updatedAt: '2026-12-19T00:00:00Z',
  }));
}

const key = (k: string): RunwayLocateTicket => ({ tracker: null, keys: [k], entityId: null });

function input(ticket: RunwayLocateTicket, over: Partial<RunwayLocateInput> = {}): RunwayLocateInput {
  return { label: 'x', ticket, workspaces: [], unlisted: [], unreadable: [], listingError: null, ...over };
}

const WORK = rows('ws-work', [
  ['section', 'This week'],
  ['issue', 'yt:READ-1'],
  ['section', 'Reader', 1],
  ['note', 'look again', 2],
  ['issue', 'yt:READ-12'],
  ['section', 'Later'],
  ['issue', 'yt:SYNC-3'],
]);
const HOME = rows('ws-home', [['issue', 'yt:READ-12'], ['issue', 'yt:PLAT-4']]);
const JIRA = rows('ws-jira', [['section', 'Ops'], ['issue', 'jira:READ-12'], ['issue', 'jira:OPS-7']]);

describe('locateOnRunways (VERM-281)', () => {
  it('several Runways: workspace, tracker, Runway # and sections, in workspace order', () => {
    const r = locateOnRunways(
      input({ tracker: 'youtrack', keys: ['READ-12'], entityId: null }, {
        workspaces: [
          { id: 'ws-work', name: 'Work', rows: WORK },
          { id: 'ws-home', name: 'Home', rows: HOME },
          { id: 'ws-jira', name: 'Jira', rows: JIRA },
        ],
      }),
    );
    expect(r.locations.map((l) => [l.workspaceName, l.tracker, l.runwayNumber, l.sections, l.openable])).toEqual([
      ['Work', 'youtrack', 2, ['This week', 'Reader'], true],
      ['Home', 'youtrack', 1, [], true],
    ]);
    expect(r.gaps).toEqual([]);
  });

  it('none: an empty list and no gaps, which the view reports as not on any Runway', () => {
    const r = locateOnRunways(input(key('NOPE-1'), { workspaces: [{ id: 'ws-work', name: 'Work', rows: WORK }] }));
    expect(r).toMatchObject({ ok: true, locations: [], gaps: [] });
  });

  it('the same key text on both trackers: a key alone finds both, each naming its tracker; a tracker keeps them apart', () => {
    const ws = [
      { id: 'ws-home', name: 'Home', rows: HOME },
      { id: 'ws-jira', name: 'Jira', rows: JIRA },
    ];
    expect(locateOnRunways(input(key('READ-12'), { workspaces: ws })).locations.map((l) => `${l.workspaceName}:${l.tracker}:${l.itemId}`)).toEqual([
      'Home:youtrack:yt:READ-12',
      'Jira:jira:jira:READ-12',
    ]);
    expect(locateOnRunways(input({ tracker: 'jira', keys: ['READ-12'], entityId: null }, { workspaces: ws })).locations.map((l) => l.itemId)).toEqual(['jira:READ-12']);
  });

  it('keys match case-insensitively', () => {
    const r = locateOnRunways(input(key('read-12'), { workspaces: [{ id: 'ws-home', name: 'Home', rows: HOME }] }));
    expect(r.locations.map((l) => l.storedId)).toEqual(['READ-12']);
  });

  it('an internal ID matches a row stored by it; a key cannot, and those rows are reported', () => {
    const stored = rows('ws-a', [['issue', 'yt:2-45'], ['issue', 'yt:2-46'], ['issue', 'yt:READ-12']]);
    const ws = [{ id: 'ws-a', name: 'A', rows: stored }];
    const byKey = locateOnRunways(input(key('READ-12'), { workspaces: ws }));
    expect(byKey.locations.map((l) => l.runwayNumber)).toEqual([3]);
    expect(byKey.gaps).toEqual([
      { workspaceId: 'ws-a', workspaceName: 'A', message: '2 tickets are stored by YouTrack internal ID, so they could not be matched by key without asking the tracker.' },
    ]);
    // A detail panel knows both: the internal ID matches, nothing is left unmatched.
    const both = locateOnRunways(input({ tracker: 'youtrack', keys: ['READ-99'], entityId: '2-46' }, { workspaces: ws }));
    expect(both.locations.map((l) => [l.storedId, l.runwayNumber])).toEqual([['2-46', 2]]);
    expect(both.gaps).toEqual([]);
  });

  it('an unreadable reference is reported, never dropped', () => {
    const bad = rows('ws-a', [['issue', 'yt:READ-12'], ['issue', 'yt:not a key'], ['issue', 'xx:READ-12']]);
    const r = locateOnRunways(input(key('READ-12'), { workspaces: [{ id: 'ws-a', name: 'A', rows: bad }] }));
    expect(r.locations).toHaveLength(1);
    expect(r.gaps.map((g) => g.message)).toEqual(['2 rows have an unreadable ticket reference and could not be checked.']);
  });

  it('a workspace whose Runway could not be read, one that is not listed, and an unreadable list are all named', () => {
    const r = locateOnRunways(
      input(key('READ-12'), {
        workspaces: [
          { id: 'ws-locked', name: 'Locked', rows: null, error: 'It was not checked: unfinished operation op-1 holds this workspace.' },
          { id: 'ws-home', name: 'Home', rows: HOME },
        ],
        unlisted: [{ id: 'ws-q', name: 'Quarantined', why: 'This workspace is quarantined on this computer, so it cannot be opened.', rows: rows('ws-q', [['issue', 'yt:READ-12']]) }],
        unreadable: [{ id: 'ws-bad', name: null, message: 'This workspace is not valid on this computer, so it cannot be opened. It has no Runway rows on this computer.' }],
        listingError: 'The workspace list could not be read.',
      }),
    );
    expect(r.locations.map((l) => [l.workspaceId, l.openable, l.reason])).toEqual([
      ['ws-home', true, null],
      ['ws-q', false, 'This workspace is quarantined on this computer, so it cannot be opened.'],
    ]);
    expect(r.gaps.map((g) => g.workspaceId)).toEqual(['', 'ws-locked', 'ws-bad']);
  });

  it('only reads: the rows given are not changed', () => {
    const copy = structuredClone(WORK);
    locateOnRunways(input(key('READ-12'), { workspaces: [{ id: 'ws-work', name: 'Work', rows: WORK }] }));
    expect(WORK).toEqual(copy);
  });
});

describe('sectionsAbove', () => {
  it('the nearest heading at each shallower depth, outermost first', () => {
    const r = rows('w', [
      ['section', 'A'],
      ['section', 'A1', 1],
      ['section', 'A1a', 2],
      ['section', 'A2', 1],
      ['note', 'n', 3],
      ['issue', 'yt:X-1'],
      ['section', 'B'],
      ['issue', 'yt:X-2'],
    ]);
    expect(sectionsAbove(r, 5)).toEqual(['A', 'A2']);
    expect(sectionsAbove(r, 7)).toEqual(['B']);
    expect(sectionsAbove(r, 0)).toEqual([]);
  });
  it('text for a result', () => {
    expect(runwayLocationText({ runwayNumber: 3, sections: ['Later', 'Soon'] })).toBe('Runway #3 · Later › Soon');
    expect(runwayLocationText({ runwayNumber: 1, sections: [] })).toBe('Runway #1');
  });
});

describe('parseRunwayLocateQuery', () => {
  const WS: RunwayLocateWorkspace[] = [
    { id: 'y', name: 'Y', tracker: 'youtrack', baseUrl: 'https://yt.example.test/youtrack' },
    { id: 'j', name: 'J', tracker: 'jira', baseUrl: 'https://example.atlassian.net' },
  ];
  it('a key on either tracker, uppercased', () => {
    expect(parseRunwayLocateQuery('  read-12 ', WS)).toEqual({ ok: true, ticket: { tracker: null, keys: ['READ-12'], entityId: null }, label: 'READ-12' });
  });
  it('a YouTrack internal ID', () => {
    expect(parseRunwayLocateQuery('2-45', WS)).toMatchObject({ ok: true, ticket: { tracker: 'youtrack', keys: [], entityId: '2-45' } });
  });
  it('a pasted link names its tracker by host', () => {
    expect(parseRunwayLocateQuery('https://yt.example.test/youtrack/issue/READ-12/cache-articles', WS)).toMatchObject({ ok: true, ticket: { tracker: 'youtrack', keys: ['READ-12'] } });
    expect(parseRunwayLocateQuery('https://example.atlassian.net/browse/OPS-7', WS)).toMatchObject({ ok: true, ticket: { tracker: 'jira', keys: ['OPS-7'] } });
    expect(parseRunwayLocateQuery('https://example.atlassian.net/jira/software/projects/OPS/boards/1?selectedIssue=OPS-8', WS)).toMatchObject({ ok: true, ticket: { tracker: 'jira', keys: ['OPS-8'] } });
  });
  it('refuses what is not a ticket', () => {
    expect(parseRunwayLocateQuery('', WS)).toEqual({ ok: false, message: 'Enter a ticket key or link.' });
    expect(parseRunwayLocateQuery('cache articles', WS)).toMatchObject({ ok: false });
    expect(parseRunwayLocateQuery('https://elsewhere.test/issue/READ-12', WS)).toEqual({
      ok: false,
      message: 'That link is not on the YouTrack or Jira server of any workspace on this computer.',
    });
    expect(parseRunwayLocateQuery('https://example.atlassian.net/wiki/spaces/X', WS)).toEqual({ ok: false, message: 'That link does not point at a ticket.' });
  });
});

describe('sanitiseRunwayLocateTicket', () => {
  it('keeps valid keys and an internal ID; refuses anything else', () => {
    expect(sanitiseRunwayLocateTicket({ tracker: 'jira', keys: ['ops-7', 'OPS-7', 'bad key'], entityId: null })).toEqual({ tracker: 'jira', keys: ['OPS-7'], entityId: null });
    expect(sanitiseRunwayLocateTicket({ tracker: 'youtrack', keys: [], entityId: '2-45' })).toEqual({ tracker: 'youtrack', keys: [], entityId: '2-45' });
    expect(sanitiseRunwayLocateTicket({ tracker: 'svn', keys: ['A-1'] })).toBeNull();
    expect(sanitiseRunwayLocateTicket({ tracker: 'jira', keys: [] })).toBeNull();
    expect(sanitiseRunwayLocateTicket('READ-12')).toBeNull();
  });
});
