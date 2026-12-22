// The coordinated Runway step's writes for an import (VERM-147): applied
// through the coordinated operation's Runway participant, they must leave a
// Runway exactly as appendImport leaves it — the same rows, kinds, positions,
// Runway #, depths and text, in the same order — for Add and for Replace.
// Fictional values only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { destinationRows } from '../../shared/runwayImportAppend';
import { runwayParticipant } from './coordinatedOperation';
import { openRunwayDb } from './runwayDb';
import { runwayImportItemWrites } from './runwayImportItemWrites';
import { createRunwayItemStore, RunwayItemStoreError, type RunwayAppend, type RunwayItemStore } from './runwayItemStore';

const AT = '2026-12-22T10:00:00.000Z';
const LATER = '2026-12-22T11:00:00.000Z';

let dir: string;
let a: DatabaseSync; // written by appendImport
let b: DatabaseSync; // written by the coordinated writes
let sa: RunwayItemStore;
let sb: RunwayItemStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vermilian-147-writes-'));
  a = openRunwayDb(join(dir, 'a.sqlite'));
  b = openRunwayDb(join(dir, 'b.sqlite'));
  // Both stores number new structural rows the same way, so the two Runways can be compared by ID.
  let na = 0;
  let nb = 0;
  sa = createRunwayItemStore(a, () => new Date(AT), () => `id-${++na}`);
  sb = createRunwayItemStore(b, () => new Date(AT), () => `id-${++nb}`);
  for (const s of [sa, sb]) {
    s.addIssue('ws-a', 'yt:A-1');
    s.addSection('ws-a', 'Now', { depth: 0 });
    s.addIssue('ws-a', 'yt:A-2');
    s.addNote('ws-a', 'keep an eye on this', { depth: 1 });
    s.addIssue('ws-b', 'yt:B-1');
  }
});
afterEach(() => {
  a.close();
  b.close();
  rmSync(dir, { recursive: true, force: true });
});

const view = (s: RunwayItemStore, ws: string) => s.list(ws).map((r) => [r.itemId, r.kind, r.position, r.runwayNumber, r.depth, r.text]);

/** Applies the writes as the coordinated Runway step does (one transaction, with its marker). */
function applyWrites(fill: Omit<RunwayAppend, 'workspaceId' | 'expected'>, ws = 'ws-a', newIdFrom = 100) {
  let n = newIdFrom;
  const writes = runwayImportItemWrites(ws, sb.list(ws), fill as never, LATER, () => `id-${++n}`);
  runwayParticipant(() => b, join(dir, 'backups')).apply({ operationId: 'op-1', actionId: '', stepNo: 1, at: LATER }, writes);
  return writes;
}

/** appendImport on the twin, numbering new rows as applyWrites does. */
function appendTwin(fill: Omit<RunwayAppend, 'workspaceId' | 'expected'>, ws = 'ws-a', newIdFrom = 100) {
  let n = newIdFrom;
  const twin = createRunwayItemStore(a, () => new Date(LATER), () => `id-${++n}`);
  twin.appendImport([{ workspaceId: ws, expected: destinationRows(sa.list(ws).map((r) => ({ itemId: r.itemId, kind: r.kind, text: r.text, depth: r.depth }))), ...fill } as RunwayAppend]);
}

describe('runwayImportItemWrites (VERM-147)', () => {
  it('Add: the new rows go at the end, in order, exactly as appendImport puts them; nothing else moves', () => {
    const fill = { rows: [{ kind: 'section' as const, text: 'Later', depth: 0 }, { kind: 'issue' as const, issueId: 'yt:A-3' }, { kind: 'note' as const, text: 'why', depth: 2 }] };
    const before = view(sb, 'ws-a');
    const writes = applyWrites(fill);
    appendTwin(fill);
    expect(view(sb, 'ws-a')).toEqual(view(sa, 'ws-a'));
    expect(view(sb, 'ws-a').slice(0, before.length)).toEqual(before);
    // Only new rows are written; every one was absent before.
    expect(writes.map((w) => w.key)).toEqual(['item:sec:id-101', 'item:yt:A-3', 'item:note:id-102']);
    // Another workspace is untouched.
    expect(view(sb, 'ws-b')).toEqual(view(sa, 'ws-b'));
  });

  it('Add with no rows writes nothing (a projects-only import)', () => {
    expect(runwayImportItemWrites('ws-a', sb.list('ws-a'), { rows: [] }, LATER)).toEqual([]);
  });

  it('Add refuses a ticket already on the Runway, or one named twice, as appendImport does', () => {
    expect(() => runwayImportItemWrites('ws-a', sb.list('ws-a'), { rows: [{ kind: 'issue', issueId: 'yt:A-1' }] }, LATER)).toThrow(RunwayItemStoreError);
    expect(() => runwayImportItemWrites('ws-a', sb.list('ws-a'), { rows: [{ kind: 'issue', issueId: 'yt:A-9' }, { kind: 'issue', issueId: 'yt:A-9' }] }, LATER)).toThrow(/twice/);
  });

  it('Replace: the Runway becomes exactly the rows, kept rows keep their identity, exactly as appendImport replaces it', () => {
    const [i1, s1, i2, n1] = sb.list('ws-a').map((r) => r.itemId);
    expect([i1, i2]).toEqual(['yt:A-1', 'yt:A-2']);
    void s1;
    void n1;
    const fill = {
      replace: true as const,
      rows: [
        { kind: 'keep' as const, itemId: 'yt:A-2', depth: 0 },
        { kind: 'section' as const, text: 'Next', depth: 0 },
        { kind: 'issue' as const, issueId: 'yt:A-5' },
        { kind: 'keep' as const, itemId: 'yt:A-1', depth: 0 },
      ],
    };
    applyWrites(fill);
    appendTwin(fill);
    expect(view(sb, 'ws-a')).toEqual(view(sa, 'ws-a'));
    // Timestamps too: a kept row keeps added_at.
    const ts = (s: RunwayItemStore) => s.list('ws-a').map((r) => [r.itemId, r.addedAt]);
    expect(ts(sb)).toEqual(ts(sa));
  });

  it('Replace refuses a kept row that is no longer there', () => {
    expect(() =>
      runwayImportItemWrites('ws-a', sb.list('ws-a'), { replace: true, rows: [{ kind: 'keep', itemId: 'yt:GONE-1', depth: 0 }] }, LATER),
    ).toThrow(RunwayItemStoreError);
  });
});
