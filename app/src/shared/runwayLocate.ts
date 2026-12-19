// Find on Runways (VERM-281): which workspaces' Runways hold a ticket, at
// which Runway # and under which section. Pure — no Electron, no React — so
// the lookup is unit-tested on plain rows. The main process gathers the rows
// from the local Runway database and the workspaces from the local workspace
// list (services/runwayLocate.ts); nothing here reads a tracker.
//
// Matching:
//   - Rows keep their tracker prefix (`yt:` / `jira:`), so READ-12 on
//     YouTrack and READ-12 on Jira are different tickets. A key with no
//     tracker (typed on its own) is looked for on both, and each match names
//     its tracker.
//   - Keys match case-insensitively. A YouTrack internal ID (2-45) matches a
//     row stored by that ID.
//   - A row stored by its internal ID cannot be matched by key without asking
//     the tracker, and a row whose stored ID is malformed matches nothing:
//     both are counted and reported, never dropped silently.

import { decodeIssueId, isValidLocalId, type TrackerKind } from './tracker';
import { parseRunwayReference } from './runwayReference';
import type { RunwayItem } from './runwayItem';

/** The ticket being looked for. */
export interface RunwayLocateTicket {
  /** The ticket's tracker; null when only a key was typed (either tracker). */
  tracker: TrackerKind | null;
  /** Its keys: the one typed, or every key it is known by (detail panels). */
  keys: string[];
  /** Its YouTrack internal ID (2-45), when known. */
  entityId: string | null;
}

/** A workspace the lookup can name, with its tracker's base URL for pasted links. */
export interface RunwayLocateWorkspace {
  id: string;
  name: string;
  tracker: TrackerKind;
  /** The YouTrack server or Jira site URL; '' when none is configured. */
  baseUrl: string;
}

export type RunwayLocateQuery = { ok: true; ticket: RunwayLocateTicket; label: string } | { ok: false; message: string };

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/;
const ENTITY_RE = /^[0-9]+-[0-9]+$/;
export const RUNWAY_LOCATE_MAX_INPUT = 2048;
export const RUNWAY_LOCATE_MAX_KEYS = 8;

const trackerName = (t: TrackerKind) => (t === 'jira' ? 'Jira' : 'YouTrack');

/**
 * What was typed or pasted: a ticket key (either tracker), a YouTrack
 * internal ID, or a ticket link on the tracker of one of the workspaces.
 */
export function parseRunwayLocateQuery(text: string, workspaces: readonly RunwayLocateWorkspace[]): RunwayLocateQuery {
  const input = text.trim();
  if (!input) return { ok: false, message: 'Enter a ticket key or link.' };
  if (input.length > RUNWAY_LOCATE_MAX_INPUT) return { ok: false, message: 'That is too long to be a ticket key or link.' };
  if (KEY_RE.test(input)) return { ok: true, ticket: { tracker: null, keys: [input.toUpperCase()], entityId: null }, label: input.toUpperCase() };
  if (ENTITY_RE.test(input) && isValidLocalId('youtrack', input)) {
    return { ok: true, ticket: { tracker: 'youtrack', keys: [], entityId: input }, label: input };
  }
  if (!/^https?:\/\//i.test(input)) return { ok: false, message: `“${input}” is not a ticket key or link.` };
  // A link names its tracker by its host: the first workspace whose tracker
  // reads it as a ticket link decides which tracker it is.
  let sawTicketUrl = false;
  for (const w of workspaces) {
    if (!w.baseUrl) continue;
    const ref = parseRunwayReference(input, w.tracker, w.baseUrl);
    if (ref.ok) {
      const key = w.tracker === 'jira' ? ref.localId.toUpperCase() : ref.localId;
      return { ok: true, ticket: { tracker: w.tracker, keys: [key.toUpperCase()], entityId: null }, label: `${key.toUpperCase()} (${trackerName(w.tracker)})` };
    }
    if (ref.code === 'not-a-ticket-url') sawTicketUrl = true;
  }
  return {
    ok: false,
    message: sawTicketUrl
      ? 'That link does not point at a ticket.'
      : 'That link is not on the YouTrack or Jira server of any workspace on this computer.',
  };
}

/** Validates a ticket sent from a detail panel. */
export function sanitiseRunwayLocateTicket(raw: unknown): RunwayLocateTicket | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const tracker = r.tracker === null || r.tracker === undefined ? null : r.tracker === 'youtrack' || r.tracker === 'jira' ? r.tracker : undefined;
  if (tracker === undefined) return null;
  if (!Array.isArray(r.keys) || r.keys.length > RUNWAY_LOCATE_MAX_KEYS) return null;
  const keys = [...new Set(r.keys.filter((k): k is string => typeof k === 'string' && KEY_RE.test(k)).map((k) => k.toUpperCase()))];
  const entityId = typeof r.entityId === 'string' && ENTITY_RE.test(r.entityId) ? r.entityId : null;
  if (keys.length === 0 && entityId === null) return null;
  return { tracker, keys, entityId };
}

/** One place the ticket is on a Runway. */
export interface RunwayLocation {
  workspaceId: string;
  /** null when the workspace is not in the workspace list (see `openable`). */
  workspaceName: string | null;
  /** The ticket row's tracker (from its stored ID). */
  tracker: TrackerKind;
  itemId: string;
  /** The key or internal ID as stored. */
  storedId: string;
  runwayNumber: number | null;
  /** The headings it sits under, outermost first; empty when none. */
  sections: string[];
  /** False when the workspace cannot be opened here; `reason` says why. */
  openable: boolean;
  reason: string | null;
}

/** A workspace whose Runway was not, or not fully, checked. */
export interface RunwayLocateGap {
  workspaceId: string;
  workspaceName: string | null;
  message: string;
}

export interface RunwayLocateFound {
  ok: true;
  label: string;
  ticket: RunwayLocateTicket;
  locations: RunwayLocation[];
  /** Workspaces that could not be checked at all, or whose rows could not all be matched. */
  gaps: RunwayLocateGap[];
}

export type RunwayLocateResult = RunwayLocateFound | { ok: false; message: string };

/** What was typed or pasted, or the ticket a detail panel shows. */
export type RunwayLocateArgs = { text: string } | { ticket: RunwayLocateTicket };

/** What the lookup reads: each Runway's rows, and why a workspace could not be read. */
export interface RunwayLocateInput {
  label: string;
  ticket: RunwayLocateTicket;
  /** Listed workspaces, in their order, with their rows (or why they could not be read). */
  workspaces: Array<{ id: string; name: string; rows: readonly RunwayItem[] | null; error?: string }>;
  /** Runways in the database whose workspace is not listed (quarantined, invalid or removed). */
  unlisted: Array<{ id: string; name: string | null; why: string; rows: readonly RunwayItem[] | null; error?: string }>;
  /** Workspaces on this computer that are not listed and have no Runway rows: named, so none is skipped silently. */
  unreadable: Array<{ id: string; name: string | null; message: string }>;
  /** Why the workspace list itself could not be read; null when it was. */
  listingError: string | null;
}

/** The headings a row sits under, outermost first: the nearest heading at each shallower depth. */
export function sectionsAbove(rows: readonly RunwayItem[], index: number): string[] {
  const out: string[] = [];
  let limit = Infinity;
  for (let j = index - 1; j >= 0 && limit > 0; j--) {
    const r = rows[j];
    if (r.kind === 'section' && r.depth < limit) {
      out.unshift((r.text ?? '').trim());
      limit = r.depth;
    }
  }
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function scan(
  ticket: RunwayLocateTicket,
  ws: { id: string; name: string | null },
  rows: readonly RunwayItem[],
  openable: boolean,
  reason: string | null,
): { locations: RunwayLocation[]; gaps: RunwayLocateGap[] } {
  const keys = new Set(ticket.keys.map((k) => k.toUpperCase()));
  const locations: RunwayLocation[] = [];
  let byInternalId = 0;
  let malformed = 0;
  rows.forEach((row, index) => {
    if (row.kind !== 'issue') return;
    const decoded = decodeIssueId(row.itemId);
    if (!decoded) {
      malformed++;
      return;
    }
    if (ticket.tracker && decoded.kind !== ticket.tracker) return;
    const local = decoded.localId;
    const internal = decoded.kind === 'youtrack' && ENTITY_RE.test(local);
    const hit = internal ? ticket.entityId === local : keys.has(local.toUpperCase());
    if (hit) {
      locations.push({
        workspaceId: ws.id,
        workspaceName: ws.name,
        tracker: decoded.kind,
        itemId: row.itemId,
        storedId: local,
        runwayNumber: row.runwayNumber,
        sections: sectionsAbove(rows, index),
        openable,
        reason,
      });
    } else if (internal && keys.size > 0 && ticket.entityId === null) {
      byInternalId++;
    }
  });
  const gaps: RunwayLocateGap[] = [];
  if (byInternalId > 0) {
    gaps.push({
      workspaceId: ws.id,
      workspaceName: ws.name,
      message: `${plural(byInternalId, 'ticket is', 'tickets are')} stored by YouTrack internal ID, so ${byInternalId === 1 ? 'it' : 'they'} could not be matched by key without asking the tracker.`,
    });
  }
  if (malformed > 0) {
    gaps.push({
      workspaceId: ws.id,
      workspaceName: ws.name,
      message: `${plural(malformed, 'row has', 'rows have')} an unreadable ticket reference and could not be checked.`,
    });
  }
  return { locations, gaps };
}

/** Every Runway holding the ticket, in workspace order, and every workspace that could not be checked. */
export function locateOnRunways(input: RunwayLocateInput): RunwayLocateFound {
  const locations: RunwayLocation[] = [];
  const gaps: RunwayLocateGap[] = [];
  if (input.listingError) gaps.push({ workspaceId: '', workspaceName: null, message: input.listingError });
  for (const w of input.workspaces) {
    if (!w.rows) {
      gaps.push({ workspaceId: w.id, workspaceName: w.name, message: w.error ?? 'Its Runway could not be read.' });
      continue;
    }
    const r = scan(input.ticket, w, w.rows, true, null);
    locations.push(...r.locations);
    gaps.push(...r.gaps);
  }
  for (const w of input.unlisted) {
    if (!w.rows) {
      gaps.push({ workspaceId: w.id, workspaceName: w.name, message: w.error ?? 'Its Runway could not be read.' });
      continue;
    }
    const r = scan(input.ticket, w, w.rows, false, w.why);
    locations.push(...r.locations);
    gaps.push(...r.gaps);
  }
  for (const w of input.unreadable) gaps.push({ workspaceId: w.id, workspaceName: w.name, message: w.message });
  return { ok: true, label: input.label, ticket: input.ticket, locations, gaps };
}

/** "Runway #3 · Later › Soon", for a result row. */
export function runwayLocationText(l: Pick<RunwayLocation, 'runwayNumber' | 'sections'>): string {
  const number = l.runwayNumber === null ? 'Runway #?' : `Runway #${l.runwayNumber}`;
  return l.sections.length > 0 ? `${number} · ${l.sections.map((s) => s || '(untitled heading)').join(' › ')}` : number;
}
