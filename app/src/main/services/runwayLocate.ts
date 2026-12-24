// Find on Runways (VERM-281), main-process half: the workspaces from the
// workspace list on this computer and each Runway's rows from the local Runway
// database, then the pure lookup (shared/runwayLocate.ts). Read-only, and no
// tracker request: a Runway's rows are its stored IDs.
//
// Each workspace's rows are read under the application write gate (VERM-247)
// with that workspace as its scope, so a Runway held by an unfinished
// coordinated operation is reported as not checked rather than read halfway
// through a change. Runways in the database whose workspace is not listed
// (quarantined, invalid or removed) are still searched and reported, marked
// as not openable; a workspace that cannot be read is named, never skipped.

import type { ActiveBackendContext } from '../../shared/activeWorkspace';
import type { RunwayItem } from '../../shared/runwayItem';
import { runwayWorkspaceTracker } from '../../shared/runwayItem';
import {
  locateOnRunways,
  parseRunwayLocateQuery,
  sanitiseRunwayLocateTicket,
  RUNWAY_LOCATE_MAX_INPUT,
  type RunwayLocateInput,
  type RunwayLocateQuery,
  type RunwayLocateResult,
  type RunwayLocateWorkspace,
} from '../../shared/runwayLocate';
import { WorkspaceWriteRefusedError, type WriteScope } from './applicationWriteGate';
import type { RunwayItemStore } from './runwayItemStore';

export interface RunwayLocateWorkspaces {
  /** Workspaces in the list, in their order. */
  listed: Array<{ id: string; name: string; order: number; backend?: ActiveBackendContext | null }>;
  /** Workspaces on this computer that are not listed, and why (quarantined, invalid). */
  other: Array<{ id: string; name: string | null; why: string }>;
  /** Why the list could not be read; null when it was. */
  listingError: string | null;
}

export interface RunwayLocateDeps {
  workspaces: () => Promise<RunwayLocateWorkspaces>;
  store: () => Pick<RunwayItemStore, 'list'>;
  /** Every workspace ID with rows in the Runway database. */
  runwayWorkspaceIds: () => string[];
  gate: { run<T>(operation: () => T | Promise<T>, scope?: WriteScope): Promise<T> };
}

const baseUrlOf = (b: ActiveBackendContext | null | undefined) => (!b ? '' : b.kind === 'jira' ? b.siteUrl : b.serverUrl) ?? '';

function refusal(err: unknown): string {
  if (err instanceof WorkspaceWriteRefusedError) {
    return err.code === 'workspace-locked'
      ? `It was not checked: unfinished operation ${err.operationId ?? '(unknown)'} holds this workspace.`
      : 'It was not checked: whether an unfinished operation holds this workspace cannot be established.';
  }
  return `Its Runway could not be read: ${(err as Error)?.message ?? String(err)}`;
}

/**
 * Looks a ticket up on every Runway on this computer. `args` is
 * `{ text }` (what was typed or pasted) or `{ ticket }` (from a detail panel).
 */
export async function locateTicketOnRunways(deps: RunwayLocateDeps, args: unknown): Promise<RunwayLocateResult> {
  const a = (typeof args === 'object' && args !== null ? args : {}) as { text?: unknown; ticket?: unknown };
  if (a.text !== undefined && (typeof a.text !== 'string' || a.text.length > RUNWAY_LOCATE_MAX_INPUT * 2)) {
    return { ok: false, message: 'Enter a ticket key or link.' };
  }
  let ws: RunwayLocateWorkspaces;
  try {
    ws = await deps.workspaces();
  } catch (err) {
    ws = { listed: [], other: [], listingError: `The workspace list could not be read: ${(err as Error)?.message ?? String(err)}` };
  }
  const trackers: RunwayLocateWorkspace[] = ws.listed.map((w) => ({ id: w.id, name: w.name, tracker: runwayWorkspaceTracker(w), baseUrl: baseUrlOf(w.backend) }));

  let query: RunwayLocateQuery;
  if (typeof a.text === 'string') query = parseRunwayLocateQuery(a.text, trackers);
  else {
    const ticket = sanitiseRunwayLocateTicket(a.ticket);
    query = ticket ? { ok: true, ticket, label: ticket.keys[0] ?? ticket.entityId ?? '' } : { ok: false, message: 'No ticket was given.' };
  }
  if (!query.ok) return query;

  const readRows = async (id: string): Promise<{ rows: RunwayItem[] | null; error?: string }> => {
    try {
      return { rows: await deps.gate.run(() => deps.store().list(id), { workspaces: [id] }) };
    } catch (err) {
      return { rows: null, error: refusal(err) };
    }
  };

  const listedIds = new Set(ws.listed.map((w) => w.id));
  const otherById = new Map(ws.other.map((o) => [o.id, o]));
  let storedIds: string[] = [];
  let storedError: string | null = null;
  try {
    storedIds = deps.runwayWorkspaceIds();
  } catch (err) {
    storedError = `The Runway database could not be read: ${(err as Error)?.message ?? String(err)}`;
  }

  const input: RunwayLocateInput = {
    label: query.label,
    ticket: query.ticket,
    workspaces: [],
    unlisted: [],
    unreadable: [],
    listingError: [ws.listingError, storedError].filter(Boolean).join(' ') || null,
  };
  for (const w of [...ws.listed].sort((x, y) => x.order - y.order)) {
    const r = await readRows(w.id);
    input.workspaces.push({ id: w.id, name: w.name, rows: r.rows, error: r.error });
  }
  for (const id of storedIds) {
    if (listedIds.has(id)) continue;
    const o = otherById.get(id);
    const r = await readRows(id);
    input.unlisted.push({ id, name: o?.name ?? null, why: o?.why ?? 'This workspace is not in the workspace list on this computer, so it cannot be opened.', rows: r.rows, error: r.error });
  }
  const searched = new Set(storedIds);
  for (const o of ws.other) {
    if (!searched.has(o.id)) input.unreadable.push({ id: o.id, name: o.name, message: `${o.why} It has no Runway rows on this computer.` });
  }
  return locateOnRunways(input);
}
