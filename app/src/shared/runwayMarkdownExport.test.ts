import { describe, expect, it } from 'vitest';
import { parseRunwaySchedule } from './runwaySchedule';
import { RUNWAY_EXPORT_OMITTED, serializeRunwayMarkdown, type RunwayExportInput, type RunwayExportRow } from './runwayMarkdownExport';

// The serializer alone (VERM-278). The round trip through the whole importer
// is main/services/runwayMarkdownExport.test.ts. Synthetic keys and
// *.example.test hosts only.

let n = 0;
const issue = (id: string, depth = 0): RunwayExportRow => ({ itemId: id, kind: 'issue', depth, text: null });
const sec = (text: string, depth = 0): RunwayExportRow => ({ itemId: `sec:${++n}`, kind: 'section', depth, text });
const note = (text: string, depth = 0): RunwayExportRow => ({ itemId: `note:${++n}`, kind: 'note', depth, text });

const YT = { kind: 'youtrack' as const, baseUrl: 'https://yt.example.test/youtrack/' };
const run = (rows: RunwayExportRow[], over: Partial<RunwayExportInput> = {}) => serializeRunwayMarkdown({ workspaceName: 'Reader', tracker: YT, rows, ...over });

/** What the parser reads back, in the import plan's terms. */
const readBack = (markdown: string) =>
  parseRunwaySchedule(markdown).groups.map((g) => ({
    name: g.name,
    rows: g.rows.map((r) => (r.kind === 'ticket' ? `ticket ${r.ticket.url ?? r.ticket.key}` : `${r.kind} ${r.depth} ${r.text}`)),
  }));

describe('serializeRunwayMarkdown', () => {
  it('writes the workspace heading, then every row in Runway order', () => {
    const doc = run([sec('Now'), issue('yt:READ-1'), note('Why.'), sec('Later', 1), issue('yt:READ-2')]);
    expect(doc.markdown).toBe(
      [
        '## Reader',
        '',
        '### Now',
        '',
        '- [ ] https://yt.example.test/youtrack/issue/READ-1',
        '',
        'Why.',
        '',
        '#### Later',
        '',
        '- [ ] https://yt.example.test/youtrack/issue/READ-2',
        '',
      ].join('\n'),
    );
    expect(doc.counts).toEqual({ tickets: 2, sections: 2, notes: 1 });
    expect(readBack(doc.markdown)).toEqual([
      { name: 'Reader', rows: ['section 0 Now', 'ticket https://yt.example.test/youtrack/issue/READ-1', 'note 0 Why.', 'section 1 Later', 'ticket https://yt.example.test/youtrack/issue/READ-2'] },
    ]);
  });

  it('names the field kinds it omits, every time', () => {
    expect(run([]).omitted).toEqual([...RUNWAY_EXPORT_OMITTED]);
    expect(RUNWAY_EXPORT_OMITTED).toEqual(['tracker-priority', 'tracker-dependencies', 'project-associations']);
  });

  it('an empty Runway is the heading alone', () => {
    const doc = run([]);
    expect(doc.markdown).toBe('## Reader\n');
    expect(readBack(doc.markdown)).toEqual([{ name: 'Reader', rows: [] }]);
    expect(doc.issues).toEqual([]);
  });

  it('is deterministic', () => {
    const rows = [sec('A'), issue('yt:READ-1'), note('- x', 1), note('# h')];
    expect(run(rows).markdown).toBe(run(rows).markdown);
  });

  it('section depth 0–4 as ### to #######, and a trailing # kept with a closing sequence', () => {
    const doc = run([sec('d0'), sec('d1', 1), sec('d2', 2), sec('d3', 3), sec('d4', 4), sec('C#', 0), sec('Issue #', 0)]);
    expect(doc.markdown).toContain('\n### d0\n\n#### d1\n\n##### d2\n\n###### d3\n\n####### d4\n\n### C#\n\n### Issue # #\n');
    expect(doc.encoded.depth4Sections).toBe(1);
    expect(readBack(doc.markdown)[0].rows.slice(-2)).toEqual(['section 0 C#', 'section 0 Issue #']);
  });

  it('a nested note goes under the list item above it when that reads back; otherwise it is a note block', () => {
    const doc = run([issue('yt:READ-1'), note('under', 1), note('- bullet', 1), note('- deeper', 2), note('beside', 2), note('orphan', 4)]);
    expect(doc.markdown).toContain('- [ ] https://yt.example.test/youtrack/issue/READ-1\n  under\n  - bullet\n    - deeper\n    beside\n');
    expect(doc.markdown).toContain('```vermilian-note depth=4\norphan\n```');
    expect(readBack(doc.markdown)[0].rows).toEqual(['ticket https://yt.example.test/youtrack/issue/READ-1', 'note 1 under', 'note 1 - bullet', 'note 2 - deeper', 'note 2 beside', 'note 4 orphan']);
  });

  it('two notes that would merge when written plainly: the second becomes a block', () => {
    const doc = run([issue('yt:READ-1'), note('one', 1), note('two', 1)]);
    expect(readBack(doc.markdown)[0].rows).toEqual(['ticket https://yt.example.test/youtrack/issue/READ-1', 'note 1 one', 'note 1 two']);
    expect(doc.encoded.noteBlocks).toBe(1);
  });

  it('a note block fence is longer than any backtick run inside', () => {
    const doc = run([note('# x ````` y')]);
    expect(doc.markdown).toContain('``````vermilian-note\n# x ````` y\n``````');
  });

  it('a Jira workspace writes /browse/ links on its site', () => {
    const doc = run([issue('jira:ABC-12')], { tracker: { kind: 'jira', baseUrl: 'https://acme.example.test' } });
    expect(doc.markdown).toBe('## Reader\n\n- [ ] https://acme.example.test/browse/ABC-12\n');
  });

  it('a ticket from the other tracker is written by its stored ID, never with this tracker’s link', () => {
    const doc = run([issue('jira:ABC-12'), issue('yt:READ-1')]);
    expect(doc.markdown).toContain('- [ ] jira:ABC-12\n');
    expect(doc.markdown).not.toContain('issue/ABC-12');
    expect(doc.issues).toEqual([expect.objectContaining({ code: 'ticket-without-link', itemId: 'jira:ABC-12', written: 'stored-id' })]);
  });

  it('a summary is escaped so it adds no reference; one that cannot be made safe is left out', () => {
    const doc = run([issue('yt:READ-1'), issue('yt:READ-2')], {
      known: { 'yt:READ-1': { summary: 'Blocks READ-2 and <https://yt.example.test/issue/READ-3>' }, 'yt:READ-2': { summary: '`READ-4`' } },
    });
    expect(doc.markdown).toContain('READ-1 — Blocks READ\\-2 and <https\\://yt.example.test/issue/READ-3>\n');
    expect(parseRunwaySchedule(doc.markdown).groups[0].references).toEqual([]);
  });

  it('a summary never replaces the stored identity, and a resolved ticket is ticked', () => {
    const doc = run([issue('yt:READ-1')], { known: { 'yt:READ-1': { summary: 'https://yt.example.test/youtrack/issue/OTHER-1', resolved: true } } });
    const t = parseRunwaySchedule(doc.markdown).groups[0].rows[0];
    expect(t).toMatchObject({ kind: 'ticket', checkbox: 'x', ticket: { key: 'READ-1' } });
  });

  it('names a row it cannot write so that it reads back exactly', () => {
    const doc = run([note('\ttab first'), note('carriage\r\nreturn'), issue('yt:READ-1', 2)]);
    expect(doc.issues.map((i) => [i.code, i.position])).toEqual([
      ['not-round-trip', 1],
      ['not-round-trip', 3],
    ]);
  });

  it('flags a file larger than the importer accepts', () => {
    const big = 'x'.repeat(16000);
    const doc = run(Array.from({ length: 70 }, () => note(big)));
    expect(doc.exceedsImportLimit).toBe(true);
    expect(doc.bytes).toBeGreaterThan(1024 * 1024);
  });

  it('screens its own output: secret-shaped text is reported by line, without the value', () => {
    const doc = run([note('ghp_abcdefghijklmnopqrstuvwxyz0123456789AB')]);
    expect(doc.violations).toHaveLength(1);
    expect(doc.violations[0].path).toBe('markdown[2]');
    expect(JSON.stringify(doc.violations)).not.toContain('ghp_');
  });
});
