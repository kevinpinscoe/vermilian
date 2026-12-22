// An import's Runway rows as the coordinated operation's Runway step
// (VERM-147, VERM-133, ADR-0015 D13).
//
// When an Apply also adds projects, the group's Runway rows are written by
// the `local.import-association` operation's Runway step (VERM-146) instead
// of appendImport, so the rows and the memberships are one recoverable
// operation. These are the item writes (`item:<item_id>`) that leave the
// Runway exactly as appendImport would: Add puts the new rows after the last
// row, in order, and moves nothing; Replace makes the Runway exactly the
// rows, a kept row keeping its ID, kind, text and added_at. The same refusals
// apply: a ticket already on the Runway (Add), a ticket named twice, a kept
// row that is no longer there. Only rows whose stored value changes are
// written, so an existing row that stays where it is is not an item at all.
// Pure apart from the IDs it generates; no Electron import.

import { randomUUID } from 'node:crypto';
import type { RunwayItem } from '../../shared/runwayItem';
import { canonicalJson, type ItemWrite } from './coordinatedOperation';
import { RunwayItemStoreError, type RunwayFillRow, type RunwayReplaceRow } from './runwayItemStore';

export type RunwayImportFill = { replace?: false; rows: readonly RunwayFillRow[] } | { replace: true; rows: readonly RunwayReplaceRow[] };

interface Stored {
  kind: string;
  position: number;
  depth: number;
  text: string | null;
  added_at: string;
  updated_at: string;
}

const itemKey = (itemId: string) => `item:${itemId}`;
const valueOf = (v: Stored) => canonicalJson(v);
const storedOf = (r: RunwayItem): Stored => ({ kind: r.kind, position: r.position, depth: r.depth, text: r.text, added_at: r.addedAt, updated_at: r.updatedAt });

/**
 * The item writes that apply `fill` to `current` (the workspace's rows in
 * position order, as RunwayItemStore.list returns them). `stamp` is the time
 * written on new and moved rows.
 */
export function runwayImportItemWrites(
  workspaceId: string,
  current: readonly RunwayItem[],
  fill: RunwayImportFill,
  stamp: string,
  newId: () => string = randomUUID,
): ItemWrite[] {
  const present = new Map(current.map((r) => [r.itemId, r]));
  const tickets = new Set<string>();
  const kept = new Set<string>();
  const planned = (fill.rows as readonly RunwayReplaceRow[]).map((row): { id: string; keep?: RunwayItem; kind: string; depth: number; text: string | null } => {
    if (row.kind === 'keep') {
      if (!fill.replace) throw new RunwayItemStoreError('invalid-workspace', `Only a replaced Runway can keep rows (workspace ${workspaceId})`);
      if (kept.has(row.itemId)) throw new RunwayItemStoreError('already-on-runway', `${row.itemId} is kept twice in workspace ${workspaceId}'s rows`);
      const old = present.get(row.itemId);
      if (!old) throw new RunwayItemStoreError('runway-changed', `${row.itemId} is no longer on workspace ${workspaceId}'s Runway`, [workspaceId]);
      kept.add(row.itemId);
      return { id: old.itemId, keep: old, kind: old.kind, depth: old.kind === 'issue' ? old.depth : row.depth, text: old.text };
    }
    if (row.kind === 'issue') {
      if (tickets.has(row.issueId)) throw new RunwayItemStoreError('already-on-runway', `${row.issueId} appears twice in workspace ${workspaceId}'s rows`);
      tickets.add(row.issueId);
      if (!fill.replace && present.has(row.issueId)) throw new RunwayItemStoreError('already-on-runway', `${row.issueId} is already on workspace ${workspaceId}'s Runway`);
      return { id: row.issueId, kind: 'issue', depth: 0, text: null };
    }
    return { id: `${row.kind === 'section' ? 'sec' : 'note'}:${newId()}`, kind: row.kind, depth: row.depth, text: row.text };
  });
  const twice = [...tickets].find((id) => kept.has(id));
  if (twice) throw new RunwayItemStoreError('already-on-runway', `${twice} is both kept and added in workspace ${workspaceId}'s rows`);

  const writes: ItemWrite[] = [];
  if (!fill.replace) {
    planned.forEach((r, i) => {
      writes.push({ workspaceId, key: itemKey(r.id), value: valueOf({ kind: r.kind, position: current.length + i + 1, depth: r.depth, text: r.text, added_at: stamp, updated_at: stamp }) });
    });
    return writes;
  }
  // Replace: rows not kept go; every row is at its new place, a kept one unchanged where it already is.
  for (const r of current) if (!kept.has(r.itemId) && !tickets.has(r.itemId)) writes.push({ workspaceId, key: itemKey(r.itemId), value: null });
  planned.forEach((r, i) => {
    const position = i + 1;
    if (r.keep) {
      const same = r.keep.position === position && r.keep.depth === r.depth;
      const next: Stored = { ...storedOf(r.keep), position, depth: r.depth, updated_at: same ? r.keep.updatedAt : stamp };
      if (valueOf(next) !== valueOf(storedOf(r.keep))) writes.push({ workspaceId, key: itemKey(r.id), value: valueOf(next) });
      return;
    }
    // A new row; a ticket already stored under this ID (not kept) is replaced by it.
    writes.push({ workspaceId, key: itemKey(r.id), value: valueOf({ kind: r.kind, position, depth: r.depth, text: r.text, added_at: stamp, updated_at: stamp }) });
  });
  return writes;
}
