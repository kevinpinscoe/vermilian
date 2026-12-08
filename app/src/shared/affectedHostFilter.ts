// The Runway's Affected host filter (VERM-228). Pure TypeScript — no
// Electron, no React — so the rules run under vitest.
//
// The filter is a view setting only. It hides ticket rows that do not match;
// it never changes the Runway's membership, order or numbering, and never
// writes to the tracker. Headings and notes always stay.
//
// Values come from the pinned Affected host field (VERM-227) — found by its
// prototype ID in each project's metadata, never by name — plus any value a
// Runway ticket holds that the metadata did not list. A host is identified by
// its bundle value IDs where the tracker reports them, so a renamed value
// stays selected; by name only where it reports none.
//
// A ticket whose Affected host is unavailable (or not read yet) is never
// treated as No affected host: while a filter is on it is hidden and counted,
// and the Runway says how many are hidden for that reason.

import { NO_AFFECTED_HOST, type AffectedHostCell } from './affectedHost';
import type { ProjectFieldValues } from './projectFieldValues';

/** One host as the filter knows it: its name and every value ID it has on these projects. */
export interface HostChoice {
  name: string;
  /** Bundle value IDs; [] when the tracker reported none. */
  ids: string[];
}

/** A workspace's selection. No hosts and no No affected host means All hosts. */
export interface AffectedHostFilter {
  hosts: HostChoice[];
  noHost: boolean;
}

export const ALL_HOSTS: AffectedHostFilter = { hosts: [], noHost: false };

export function isAllHosts(f: AffectedHostFilter | null | undefined): boolean {
  return !f || (f.hosts.length === 0 && !f.noHost);
}

/** An option the filter offers. */
export interface HostOption extends HostChoice {
  /** Every value it stands for is archived. */
  archived: boolean;
  /** Selected, but no longer offered by any project nor held by any ticket. */
  stale?: boolean;
}

/** Whether a selected host and a host the tracker reports are the same host. */
export function sameHost(a: HostChoice, b: HostChoice): boolean {
  if (a.ids.length > 0 && b.ids.length > 0) return a.ids.some((id) => b.ids.includes(id));
  return a.name === b.name;
}

/**
 * The options, in each project's bundle order, projects in the order given,
 * then values held by tickets but listed by no project. One option per name;
 * the same name in two bundles keeps both IDs. Then any selected host that is
 * in none of those, marked stale, so it can still be cleared.
 */
export function hostFilterOptions(
  prototypeId: string,
  perProject: Iterable<ProjectFieldValues | null | undefined>,
  cells: Iterable<AffectedHostCell | null | undefined>,
  selected: readonly HostChoice[] = [],
): HostOption[] {
  const out: HostOption[] = [];
  const addValue = (name: string, id: string | null, archived: boolean) => {
    const byId = id ? out.find((o) => o.ids.includes(id)) : undefined;
    const existing = byId ?? out.find((o) => o.name === name);
    if (existing) {
      if (id && !existing.ids.includes(id)) existing.ids.push(id);
      existing.archived = existing.archived && archived;
      return;
    }
    out.push({ name, ids: id ? [id] : [], archived });
  };
  for (const values of perProject) {
    const field = values?.byPrototype?.[prototypeId];
    for (const v of field?.values ?? []) addValue(v.name, v.id, v.archived);
  }
  for (const c of cells) if (c?.state === 'value') addValue(c.name, c.valueId, false);
  for (const s of selected) {
    if (!out.some((o) => sameHost(o, s))) out.push({ name: s.name, ids: [...s.ids], archived: false, stale: true });
  }
  return out;
}

/** Options whose name contains the search text, ignoring case. */
export function searchHostOptions<T extends { name: string }>(options: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? options.filter((o) => o.name.toLowerCase().includes(q)) : [...options];
}

/** Whether No affected host is shown for this search. */
export function noHostMatchesSearch(query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || NO_AFFECTED_HOST.toLowerCase().includes(q);
}

/** The selection with `option` turned on or off. */
export function toggleHost(f: AffectedHostFilter, option: HostChoice): AffectedHostFilter {
  const on = f.hosts.some((h) => sameHost(h, option));
  return {
    ...f,
    hosts: on ? f.hosts.filter((h) => !sameHost(h, option)) : [...f.hosts, { name: option.name, ids: [...option.ids] }],
  };
}

/**
 * The selection with each host's name brought up to date from the options
 * (a renamed value keeps its ID), so the label and the saved copy follow.
 */
export function refreshSelectedNames(f: AffectedHostFilter, options: readonly HostOption[]): AffectedHostFilter {
  let changed = false;
  const hosts = f.hosts.map((h) => {
    const o = options.find((x) => !x.stale && sameHost(x, h));
    if (!o || o.name === h.name) return h;
    changed = true;
    return { name: o.name, ids: h.ids };
  });
  return changed ? { ...f, hosts } : f;
}

/** The control's label. */
export function hostFilterLabel(f: AffectedHostFilter | null | undefined): string {
  if (!f || isAllHosts(f)) return 'All hosts';
  const parts = f.hosts.map((h) => h.name);
  if (f.noHost) parts.push(NO_AFFECTED_HOST);
  return parts.length <= 2 ? parts.join(', ') : `${parts.length} selected`;
}

/**
 * What the filter does with one ticket row:
 *   shown    it matches (or the filter is All hosts);
 *   hidden   its host is known and not selected;
 *   unknown  its host is unavailable or not read yet — hidden, but counted,
 *            never taken for No affected host.
 */
export type HostFilterVerdict = 'shown' | 'hidden' | 'unknown';

export function hostFilterVerdict(cell: AffectedHostCell | null | undefined, f: AffectedHostFilter | null | undefined): HostFilterVerdict {
  if (!f || isAllHosts(f)) return 'shown';
  if (!cell) return 'unknown';
  switch (cell.state) {
    case 'value':
      return f.hosts.some((h) => sameHost(h, { name: cell.name, ids: cell.valueId ? [cell.valueId] : [] })) ? 'shown' : 'hidden';
    case 'empty':
      return f.noHost ? 'shown' : 'hidden';
    default:
      return 'unknown';
  }
}

/**
 * The rows the filter leaves, in their Runway order: every heading and note,
 * and each ticket row whose verdict is `shown`. Nothing is renumbered.
 */
export function applyHostFilter<R extends { kind: string }>(
  rows: readonly R[],
  cellOf: (row: R) => AffectedHostCell | null,
  f: AffectedHostFilter | null | undefined,
): { visible: R[]; shownTickets: number; hiddenUnknown: number } {
  const visible: R[] = [];
  let shownTickets = 0;
  let hiddenUnknown = 0;
  for (const row of rows) {
    if (row.kind !== 'ticket') {
      visible.push(row);
      continue;
    }
    const v = hostFilterVerdict(cellOf(row), f);
    if (v === 'shown') {
      visible.push(row);
      shownTickets++;
    } else if (v === 'unknown') {
      hiddenUnknown++;
    }
  }
  return { visible, shownTickets, hiddenUnknown };
}

const MAX_HOSTS = 500;

function sanitiseFilter(raw: unknown): AffectedHostFilter | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.noHost !== 'boolean' || !Array.isArray(r.hosts) || r.hosts.length > MAX_HOSTS) return null;
  const hosts: HostChoice[] = [];
  for (const h of r.hosts) {
    if (typeof h !== 'object' || h === null) return null;
    const { name, ids } = h as Record<string, unknown>;
    if (typeof name !== 'string' || name === '' || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id !== '')) return null;
    hosts.push({ name, ids: [...new Set(ids as string[])] });
  }
  return { hosts, noHost: r.noHost };
}

/** Keeps each well-formed, non-default entry; anything else is dropped. */
export function sanitiseHostFilters(value: unknown): Record<string, AffectedHostFilter> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, AffectedHostFilter> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id === '__proto__') continue;
    const f = sanitiseFilter(raw);
    if (f && !isAllHosts(f)) out[id] = f;
  }
  return out;
}

/** One workspace's entry parsed, or undefined when it is not a valid filter (null stays null: All hosts). */
export function parseHostFilter(raw: unknown): AffectedHostFilter | null | undefined {
  if (raw === null) return null;
  return sanitiseFilter(raw) ?? undefined;
}

/** The saved map with one workspace's filter set, or removed for All hosts. */
export function withHostFilter(
  saved: Readonly<Record<string, AffectedHostFilter>>,
  workspaceId: string,
  f: AffectedHostFilter | null,
): Record<string, AffectedHostFilter> {
  const next = { ...saved };
  if (f && !isAllHosts(f)) next[workspaceId] = f;
  else delete next[workspaceId];
  return next;
}
