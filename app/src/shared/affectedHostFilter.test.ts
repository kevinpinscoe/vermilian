import { describe, expect, it } from 'vitest';
import type { AffectedHostCell } from './affectedHost';
import {
  ALL_HOSTS,
  applyHostFilter,
  hostFilterLabel,
  hostFilterOptions,
  hostFilterVerdict,
  isAllHosts,
  noHostMatchesSearch,
  parseHostFilter,
  refreshSelectedNames,
  sanitiseHostFilters,
  searchHostOptions,
  toggleHost,
  withHostFilter,
  type AffectedHostFilter,
} from './affectedHostFilter';
import type { ProjectFieldValues } from './projectFieldValues';

const AH = '91-7';
const value = (name: string, valueId: string | null = `92-${name}`): AffectedHostCell => ({ state: 'value', name, valueId });
const EMPTY: AffectedHostCell = { state: 'empty' };
const UNAVAILABLE: AffectedHostCell = { state: 'unavailable', reason: 'Unavailable: x' };
const project = (byPrototype: ProjectFieldValues['byPrototype']): ProjectFieldValues => ({ fields: {}, priorityOrder: [], byPrototype });
const vals = (...names: string[]) => names.map((name) => ({ id: `92-${name}`, name, archived: false }));
const only = (...names: string[]): AffectedHostFilter => ({ hosts: names.map((name) => ({ name, ids: [`92-${name}`] })), noHost: false });

describe('Affected host filter predicate (VERM-228)', () => {
  it('All hosts shows every ticket, whatever its cell', () => {
    for (const c of [value('host-a'), EMPTY, UNAVAILABLE, null]) {
      expect(hostFilterVerdict(c, null)).toBe('shown');
      expect(hostFilterVerdict(c, ALL_HOSTS)).toBe('shown');
    }
  });

  it('matches one or several hosts by value ID', () => {
    expect(hostFilterVerdict(value('host-a'), only('host-a'))).toBe('shown');
    expect(hostFilterVerdict(value('host-b'), only('host-a'))).toBe('hidden');
    expect(hostFilterVerdict(value('host-b'), only('host-a', 'host-b'))).toBe('shown');
  });

  it('a renamed value stays matched by its ID; a same-name value with another ID does not match', () => {
    const f = only('host-a');
    expect(hostFilterVerdict(value('host-a-renamed', '92-host-a'), f)).toBe('shown');
    expect(hostFilterVerdict(value('host-a', '92-other'), f)).toBe('hidden');
  });

  it('matches by name only where the tracker reported no ID', () => {
    expect(hostFilterVerdict(value('host-a', null), only('host-a'))).toBe('shown');
    expect(hostFilterVerdict(value('host-a'), { hosts: [{ name: 'host-a', ids: [] }], noHost: false })).toBe('shown');
  });

  it('No affected host matches an empty value only', () => {
    const f: AffectedHostFilter = { hosts: [], noHost: true };
    expect(hostFilterVerdict(EMPTY, f)).toBe('shown');
    expect(hostFilterVerdict(value('host-a'), f)).toBe('hidden');
    expect(hostFilterVerdict(EMPTY, only('host-a'))).toBe('hidden');
  });

  it('never treats an unavailable or unread cell as No affected host', () => {
    const f: AffectedHostFilter = { hosts: [], noHost: true };
    expect(hostFilterVerdict(UNAVAILABLE, f)).toBe('unknown');
    expect(hostFilterVerdict({ state: 'not-applicable' }, f)).toBe('unknown');
    expect(hostFilterVerdict(null, f)).toBe('unknown');
  });
});

describe('applying the filter to Runway rows (VERM-228)', () => {
  type Row = { kind: 'ticket' | 'section' | 'note'; id: string; n?: number; cell?: AffectedHostCell | null };
  const rows: Row[] = [
    { kind: 'section', id: 's1' },
    { kind: 'ticket', id: 'A', n: 1, cell: value('host-a') },
    { kind: 'note', id: 'n1' },
    { kind: 'ticket', id: 'B', n: 2, cell: value('host-b') },
    { kind: 'ticket', id: 'C', n: 3, cell: EMPTY },
    { kind: 'ticket', id: 'D', n: 4, cell: UNAVAILABLE },
    { kind: 'ticket', id: 'E', n: 5, cell: value('host-a') },
  ];
  const cellOf = (r: Row) => r.cell ?? null;

  it('hides non-matching tickets only, keeping headings, notes, order and numbers', () => {
    const r = applyHostFilter(rows, cellOf, only('host-a'));
    expect(r.visible.map((x) => x.id)).toEqual(['s1', 'A', 'n1', 'E']);
    expect(r.visible.filter((x) => x.kind === 'ticket').map((x) => x.n)).toEqual([1, 5]);
    expect(r.shownTickets).toBe(2);
    expect(r.hiddenUnknown).toBe(1);
  });

  it('combines hosts and No affected host', () => {
    const r = applyHostFilter(rows, cellOf, { ...only('host-b'), noHost: true });
    expect(r.visible.map((x) => x.id)).toEqual(['s1', 'n1', 'B', 'C']);
  });

  it('leaves every row for All hosts, and returns the rows unchanged', () => {
    const r = applyHostFilter(rows, cellOf, null);
    expect(r.visible).toEqual(rows);
    expect(r.hiddenUnknown).toBe(0);
  });

  it('an empty result keeps the headings and reports no ticket shown', () => {
    const r = applyHostFilter(rows, cellOf, only('host-z'));
    expect(r.shownTickets).toBe(0);
    expect(r.visible.map((x) => x.id)).toEqual(['s1', 'n1']);
  });
});

describe('filter options (VERM-228)', () => {
  it('come from the pinned field by prototype ID, never another field with the same name', () => {
    const p = project({
      [AH]: { name: 'Affected host', values: vals('host-a', 'host-b') },
      '91-900': { name: 'Affected host', values: vals('decoy') },
      '91-6': { name: 'Edit host', values: vals('edit-only') },
    });
    expect(hostFilterOptions(AH, [p], []).map((o) => o.name)).toEqual(['host-a', 'host-b']);
  });

  it('follow a renamed field, merge projects in order and add values tickets hold', () => {
    const p1 = project({ [AH]: { name: 'Impacted host', values: vals('host-b', 'host-a') } });
    const p2 = project({ [AH]: { name: 'Impacted host', values: vals('host-a', 'host-c') } });
    const opts = hostFilterOptions(AH, [p1, undefined, p2], [value('host-x'), EMPTY, null]);
    expect(opts.map((o) => o.name)).toEqual(['host-b', 'host-a', 'host-c', 'host-x']);
    expect(opts.find((o) => o.name === 'host-a')?.ids).toEqual(['92-host-a']);
  });

  it('one option per name, keeping each bundle\'s ID; archived only when every value is', () => {
    const p1 = project({ [AH]: { name: 'Affected host', values: [{ id: '1-a', name: 'host-a', archived: true }] } });
    const p2 = project({ [AH]: { name: 'Affected host', values: [{ id: '2-a', name: 'host-a', archived: false }] } });
    expect(hostFilterOptions(AH, [p1, p2], [])).toEqual([{ name: 'host-a', ids: ['1-a', '2-a'], archived: false }]);
  });

  it('keep a selected host no project offers, marked stale, so it can be cleared', () => {
    const opts = hostFilterOptions(AH, [project({ [AH]: { name: 'Affected host', values: vals('host-a') } })], [], [{ name: 'gone', ids: ['92-gone'] }]);
    expect(opts.at(-1)).toEqual({ name: 'gone', ids: ['92-gone'], archived: false, stale: true });
  });

  it('search matches names ignoring case; No affected host is found by its own name', () => {
    const opts = hostFilterOptions(AH, [project({ [AH]: { name: 'x', values: vals('Alpha', 'beta', 'ALPS') } })], []);
    expect(searchHostOptions(opts, ' al ').map((o) => o.name)).toEqual(['Alpha', 'ALPS']);
    expect(searchHostOptions(opts, '').length).toBe(3);
    expect(noHostMatchesSearch('no aff')).toBe(true);
    expect(noHostMatchesSearch('alpha')).toBe(false);
  });
});

describe('selection (VERM-228)', () => {
  it('toggles hosts, and the label names the selection', () => {
    const a = { name: 'host-a', ids: ['92-host-a'] };
    let f = toggleHost(ALL_HOSTS, a);
    expect(hostFilterLabel(f)).toBe('host-a');
    f = { ...toggleHost(f, { name: 'host-b', ids: ['92-host-b'] }), noHost: true };
    expect(hostFilterLabel(f)).toBe('3 selected');
    f = toggleHost(toggleHost(f, a), { name: 'host-b', ids: ['92-host-b'] });
    expect(hostFilterLabel(f)).toBe('No affected host');
    expect(isAllHosts({ ...f, noHost: false })).toBe(true);
    expect(hostFilterLabel(null)).toBe('All hosts');
  });

  it('a renamed value updates the saved name; unchanged selections are returned as they are', () => {
    const f = only('host-a');
    const opts = [{ name: 'host-a2', ids: ['92-host-a'], archived: false }];
    expect(refreshSelectedNames(f, opts).hosts).toEqual([{ name: 'host-a2', ids: ['92-host-a'] }]);
    expect(refreshSelectedNames(f, [{ name: 'host-a', ids: ['92-host-a'], archived: false }])).toBe(f);
  });
});

describe('persistence (VERM-228)', () => {
  it('keeps one entry per workspace and removes it for All hosts', () => {
    let saved = withHostFilter({}, 'ws-1', only('host-a'));
    saved = withHostFilter(saved, 'ws-2', { hosts: [], noHost: true });
    expect(Object.keys(saved)).toEqual(['ws-1', 'ws-2']);
    saved = withHostFilter(saved, 'ws-1', null);
    expect(saved).toEqual({ 'ws-2': { hosts: [], noHost: true } });
    expect(withHostFilter(saved, 'ws-2', ALL_HOSTS)).toEqual({});
  });

  it('drops malformed entries, defaults and __proto__ when reading the settings file', () => {
    const raw = JSON.parse(`{
      "ok": {"hosts":[{"name":"host-a","ids":["92-host-a","92-host-a"]}],"noHost":false},
      "none": {"hosts":[],"noHost":true},
      "all": {"hosts":[],"noHost":false},
      "badName": {"hosts":[{"name":"","ids":[]}],"noHost":false},
      "badIds": {"hosts":[{"name":"x","ids":[1]}],"noHost":false},
      "noFlag": {"hosts":[]},
      "__proto__": {"hosts":[],"noHost":true}
    }`);
    expect(sanitiseHostFilters(raw)).toEqual({
      ok: { hosts: [{ name: 'host-a', ids: ['92-host-a'] }], noHost: false },
      none: { hosts: [], noHost: true },
    });
    expect(sanitiseHostFilters([])).toEqual({});
    expect(sanitiseHostFilters('x')).toEqual({});
  });

  it('a change is parsed strictly: null is All hosts, anything malformed is refused', () => {
    expect(parseHostFilter(null)).toBeNull();
    expect(parseHostFilter({ hosts: [], noHost: true })).toEqual({ hosts: [], noHost: true });
    expect(parseHostFilter({ hosts: 'x', noHost: true })).toBeUndefined();
    expect(parseHostFilter(undefined)).toBeUndefined();
  });
});
