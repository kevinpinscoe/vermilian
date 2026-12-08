// What a Markdown import in Replace existing Runway mode makes of a
// workspace's Runway (VERM-225). Pure: the preview shows it, and the main
// process works it out again inside Apply's transaction. Spec:
// spec/features/workspace-runway.md, Markdown import.
//
// The result is exactly the file's rows, in file order: its tickets, sections
// and notes. Rows already on the Runway that the file also has are retained —
// the same stored row, so it keeps its ID and the date it was added — and
// moved to the file's place; the rest of the file is added; whatever the
// Runway has that the file does not is removed.
//
// Matching is the append plan's (shared/runwayImportAppend.ts): a ticket is
// the same when any of its tracker-qualified IDs match, from either side;
// sections and notes match by kind, text (ignoring trailing whitespace) and
// occurrence. A retained section or note takes the file's depth; a retained
// ticket keeps its own.
//
// A saved ticket that could not be read leaves its identity uncertain. Replace
// would either remove it or keep a second copy of it under another key, so
// while one is unmatched nothing can be replaced (Unable to verify).
//
// Reordered: retained tickets whose order relative to the other retained
// tickets changes — the fewest that explain the new order (those outside a
// longest run that keeps its order).

import type { RunwayImportApplyRow } from './runwayImport';
import { savedKey, type RunwayDestinationRow, type RunwaySavedIdentity } from './runwayImportAppend';

export interface RunwayReplacePlan {
  /** Per file row: the stored row it retains, or null when it is added. */
  keep: (string | null)[];
  /** Ticket keys, in file order. */
  retained: string[];
  added: string[];
  /** Ticket keys of the Runway's tickets the file does not have, in Runway order. */
  removed: string[];
  /** Retained tickets whose relative order changes, in file order. */
  reordered: string[];
  /** Sections and notes as the result has them, and those of the Runway it removes. */
  sections: number;
  notes: number;
  removedSections: number;
  removedNotes: number;
  /** Keys of the Runway's tickets whose identity could not be read and that the file does not name directly. */
  unverified: string[];
  /** True while any is: nothing may be replaced. */
  unableToVerify: boolean;
  /** Keys of saved tickets two file rows both resolve to; the preview makes the second a duplicate first. */
  conflicts: string[];
  /** The result is the Runway as it is: same rows, order and depths. */
  unchanged: boolean;
}

const textKey = (kind: string, text: string | null) => `${kind}\n${(text ?? '').trimEnd()}`;

/** Indices of a longest strictly increasing subsequence of `xs`. */
function longestIncreasing(xs: readonly number[]): Set<number> {
  const tails: number[] = []; // index into xs of the smallest tail of each length
  const prev: number[] = new Array(xs.length).fill(-1);
  xs.forEach((x, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[tails[mid]] < x) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const out = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.add(i);
  return out;
}

/**
 * The replace plan for `rows` (the file's rows for one group) against the
 * destination's current rows. `ticketAliases[i]` is every tracker-qualified
 * ID file row i's ticket answered to (its stored ID included); `identities`
 * holds each saved ticket row's, by item ID.
 */
export function planRunwayReplace(
  rows: readonly RunwayImportApplyRow[],
  ticketAliases: readonly (readonly string[] | undefined)[],
  destination: readonly RunwayDestinationRow[],
  identities: Readonly<Record<string, RunwaySavedIdentity | undefined>>,
): RunwayReplacePlan {
  // The saved tickets, by every ID they go by.
  const byAlias = new Map<string, number>();
  const saved: { row: RunwayDestinationRow; index: number; key: string; verified: boolean; ticket: number }[] = [];
  destination.forEach((row, index) => {
    if (row.kind !== 'issue') return;
    const id = identities[row.itemId];
    const entry = { row, index, key: id?.key ?? savedKey(row.itemId), verified: id?.state === 'resolved', ticket: saved.length };
    saved.push(entry);
    for (const alias of new Set([row.itemId, ...(id?.state === 'resolved' ? id.aliases : [])])) {
      if (!byAlias.has(alias)) byAlias.set(alias, entry.ticket);
    }
  });
  // Sections and notes, by kind and text, in Runway order.
  const structural = new Map<string, number[]>();
  destination.forEach((row, index) => {
    if (row.kind === 'issue') return;
    const k = textKey(row.kind, row.text);
    structural.set(k, [...(structural.get(k) ?? []), index]);
  });

  const keep: (string | null)[] = [];
  const keptIndex: (number | null)[] = []; // per file row: the destination index retained
  const matchedTickets = new Set<number>();
  const used = new Map<string, number>();
  const retained: string[] = [];
  const retainedOrder: { key: string; savedTicket: number }[] = [];
  const added: string[] = [];
  const conflicts: string[] = [];
  let sections = 0;
  let notes = 0;

  rows.forEach((row, i) => {
    if (row.kind === 'ticket') {
      const aliases = [...new Set([row.issueId, ...(ticketAliases[i] ?? [])])];
      const hit = aliases.map((a) => byAlias.get(a)).find((x) => x !== undefined);
      if (hit === undefined) {
        keep.push(null);
        keptIndex.push(null);
        added.push(savedKey(row.issueId));
        return;
      }
      const s = saved[hit];
      if (matchedTickets.has(hit)) {
        conflicts.push(s.key);
        keep.push(null);
        keptIndex.push(null);
        return;
      }
      matchedTickets.add(hit);
      keep.push(s.row.itemId);
      keptIndex.push(s.index);
      retained.push(s.key);
      retainedOrder.push({ key: s.key, savedTicket: hit });
      return;
    }
    if (row.kind === 'section') sections++;
    else notes++;
    const k = textKey(row.kind, row.text);
    const n = used.get(k) ?? 0;
    used.set(k, n + 1);
    const at = structural.get(k)?.[n];
    keep.push(at === undefined ? null : destination[at].itemId);
    keptIndex.push(at === undefined ? null : at);
  });

  const unverified = saved.filter((s) => !s.verified && !matchedTickets.has(s.ticket)).map((s) => s.key);
  const removed = saved.filter((s) => !matchedTickets.has(s.ticket)).map((s) => s.key);
  const keptStructural = new Set(keptIndex.filter((x): x is number => x !== null));
  let removedSections = 0;
  let removedNotes = 0;
  destination.forEach((row, index) => {
    if (row.kind === 'section' && !keptStructural.has(index)) removedSections++;
    if (row.kind === 'note' && !keptStructural.has(index)) removedNotes++;
  });

  const inOrder = longestIncreasing(retainedOrder.map((r) => r.savedTicket));
  const reordered = retainedOrder.filter((_, i) => !inOrder.has(i)).map((r) => r.key);

  const unchanged =
    rows.length === destination.length &&
    keptIndex.every((at, i) => at === i) &&
    rows.every((r, i) => r.kind === 'ticket' || r.depth === destination[i].depth);

  return {
    keep,
    retained,
    added,
    removed,
    reordered,
    sections,
    notes,
    removedSections,
    removedNotes,
    unverified,
    unableToVerify: unverified.length > 0,
    conflicts,
    unchanged,
  };
}
