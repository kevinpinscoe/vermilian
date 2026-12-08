// The Replace existing Runway plan (VERM-225): diff classification, ordering
// and the checks that must hold before anything is written. Synthetic keys.

import { describe, expect, it } from 'vitest';
import type { RunwayImportApplyRow } from './runwayImport';
import type { RunwayDestinationRow, RunwaySavedIdentity } from './runwayImportAppend';
import { planRunwayReplace } from './runwayImportReplace';

const t = (key: string, line = 1): RunwayImportApplyRow => ({ kind: 'ticket', issueId: `yt:${key}`, text: key, line });
const sec = (text: string, depth = 0): RunwayImportApplyRow => ({ kind: 'section', text, depth, line: 1 });
const nt = (text: string, depth = 0): RunwayImportApplyRow => ({ kind: 'note', text, depth, line: 1 });

const saved = (key: string): RunwayDestinationRow => ({ itemId: `yt:${key}`, kind: 'issue', text: null, depth: 0 });
const savedSec = (id: string, text: string, depth = 0): RunwayDestinationRow => ({ itemId: id, kind: 'section', text, depth });
const savedNote = (id: string, text: string, depth = 0): RunwayDestinationRow => ({ itemId: id, kind: 'note', text, depth });

function resolved(rows: readonly RunwayDestinationRow[], extra: Record<string, string[]> = {}): Record<string, RunwaySavedIdentity> {
  return Object.fromEntries(
    rows
      .filter((r) => r.kind === 'issue')
      .map((r) => [r.itemId, { itemId: r.itemId, state: 'resolved' as const, key: r.itemId.slice(3), aliases: [r.itemId, ...(extra[r.itemId] ?? [])] }]),
  );
}

describe('planRunwayReplace', () => {
  it('classifies retained, added, removed and reordered tickets, and keeps the retained rows', () => {
    const dest = [saved('A-1'), saved('A-2'), saved('A-3'), saved('A-4')];
    const rows = [t('A-3'), t('A-1'), t('A-5'), t('A-2')];
    const p = planRunwayReplace(rows, [], dest, resolved(dest));
    expect(p.keep).toEqual(['yt:A-3', 'yt:A-1', null, 'yt:A-2']);
    expect(p.retained).toEqual(['A-3', 'A-1', 'A-2']);
    expect(p.added).toEqual(['A-5']);
    expect(p.removed).toEqual(['A-4']);
    // A-1, A-2 keep their relative order; only A-3 moved.
    expect(p.reordered).toEqual(['A-3']);
    expect(p.unchanged).toBe(false);
    expect(p.unableToVerify).toBe(false);
  });

  it('reports the fewest reordered tickets', () => {
    const dest = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'].map(saved);
    const p = planRunwayReplace(['A-2', 'A-3', 'A-4', 'A-5', 'A-1'].map((k) => t(k)), [], dest, resolved(dest));
    expect(p.reordered).toEqual(['A-1']);
    const q = planRunwayReplace(['A-5', 'A-4', 'A-3', 'A-2', 'A-1'].map((k) => t(k)), [], dest, resolved(dest));
    expect(q.reordered).toHaveLength(4);
  });

  it('matches a ticket under any of its IDs, from either side', () => {
    const dest = [saved('OLD-7'), saved('B-2')];
    // The saved OLD-7 now answers NEW-7; the file's B-20 answers B-2 too.
    const ids = resolved(dest, { 'yt:OLD-7': ['yt:NEW-7'] });
    const p = planRunwayReplace([t('NEW-7'), t('B-20')], [undefined, ['yt:B-20', 'yt:B-2']], dest, ids);
    expect(p.keep).toEqual(['yt:OLD-7', 'yt:B-2']);
    expect(p.added).toEqual([]);
    expect(p.removed).toEqual([]);
  });

  it('keeps sections and notes by kind, text and occurrence, with the file’s depth', () => {
    const dest = [savedSec('sec:1', 'Later'), saved('A-1'), savedNote('note:1', 'Ship it  '), savedSec('sec:2', 'Later'), savedNote('note:2', 'Old note')];
    const rows = [sec('Later', 1), nt('Ship it'), t('A-1'), sec('Done')];
    const p = planRunwayReplace(rows, [], dest, resolved(dest));
    // The first Later is kept; trailing whitespace is ignored; the second Later and Old note are removed.
    expect(p.keep).toEqual(['sec:1', 'note:1', 'yt:A-1', null]);
    expect(p.sections).toBe(2);
    expect(p.notes).toBe(1);
    expect(p.removedSections).toBe(1);
    expect(p.removedNotes).toBe(1);
  });

  it('is unchanged only when the rows, order and depths are the same', () => {
    const dest = [savedSec('sec:1', 'Now'), saved('A-1'), savedNote('note:1', 'why', 1)];
    expect(planRunwayReplace([sec('Now'), t('A-1'), nt('why', 1)], [], dest, resolved(dest)).unchanged).toBe(true);
    expect(planRunwayReplace([sec('Now'), t('A-1'), nt('why', 0)], [], dest, resolved(dest)).unchanged).toBe(false);
    expect(planRunwayReplace([t('A-1'), sec('Now'), nt('why', 1)], [], dest, resolved(dest)).unchanged).toBe(false);
    expect(planRunwayReplace([sec('Now'), t('A-1')], [], dest, resolved(dest)).unchanged).toBe(false);
  });

  it('is Unable to verify while a saved ticket that the file does not name directly cannot be read', () => {
    const dest = [saved('A-1'), saved('A-2')];
    const ids: Record<string, RunwaySavedIdentity> = {
      ...resolved([dest[0]]),
      'yt:A-2': { itemId: 'yt:A-2', state: 'unverified', key: 'A-2', reason: 'not readable' },
    };
    const p = planRunwayReplace([t('A-1')], [], dest, ids);
    expect(p.unableToVerify).toBe(true);
    expect(p.unverified).toEqual(['A-2']);
    // Named directly by its stored ID, it is retained and nothing is uncertain.
    expect(planRunwayReplace([t('A-1'), t('A-2')], [], dest, ids).unableToVerify).toBe(false);
  });

  it('reports two file rows resolving to one saved ticket', () => {
    const dest = [saved('A-1')];
    const p = planRunwayReplace([t('A-1'), t('A-9')], [undefined, ['yt:A-9', 'yt:A-1']], dest, resolved(dest));
    expect(p.conflicts).toEqual(['A-1']);
  });

  it('replaces an empty Runway with the whole file', () => {
    const p = planRunwayReplace([sec('Now'), t('A-1'), nt('n')], [], [], {});
    expect(p.keep).toEqual([null, null, null]);
    expect(p.added).toEqual(['A-1']);
    expect(p.unchanged).toBe(false);
  });
});
