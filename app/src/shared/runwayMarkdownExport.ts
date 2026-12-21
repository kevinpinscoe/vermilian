// Runway Markdown export (VERM-278, parent VERM-269): one workspace's Runway
// rows written as a human-readable Markdown schedule that the Runway Markdown
// importer (shared/runwaySchedule.ts, VERM-100) reads back as the same rows.
// Pure — no I/O, no Electron, no React — so it runs in either process and in
// unit tests. The main process supplies the rows (main/services/
// runwayMarkdownExport.ts); this module reads nothing else.
//
// What goes in, and nothing more (an explicit allowlist): the Runway rows
// (kind, stored ID, depth, text), the workspace's name, its tracker kind and
// its tracker's public base URL, and — only where the caller already holds
// them locally — ticket summaries and resolved state. No configuration
// object, credential reference or path is ever passed in, so none can come
// out; exportViolations (shared/trackerIdentity.ts) screens the result as a
// second line of defence.
//
// The written form, in Runway order:
//   ## <workspace name>
//   ### … ###### <section>          depth 0–3
//   ####### <section>               depth 4 (the VERM-278 amendment)
//   - [ ] <ticket URL> — <summary>   a ticket; `[x]` when known resolved
//   - [ ] [2-45](<ticket URL> "vermilian-id")   a ticket stored by its
//                                   YouTrack internal ID (VERM-279)
//   <note as written>               when it reads back as exactly that note
//   ```vermilian-note depth=N       any other note (the VERM-278 amendment):
//   <note text, verbatim>           its lines exactly, never a ticket,
//   ```                             heading or list on re-import
//
// Every row is checked by parsing what was written: a note is written as
// itself only when the importer reads it back as the same note at the same
// depth, and otherwise as a note block. The whole document is parsed again
// at the end, and anything that would not come back exactly is named in
// `issues` — nothing is lost silently.
//
// Tracker priority, tracker dependencies and project associations are not
// Runway data and the format has no syntax for them (D1 option (a), Kevin,
// 2026-12-17): they are omitted, and `omitted` names them for the success
// message and the documentation.

import { RUNWAY_IMPORT_MAX_TEXT, RUNWAY_MARKDOWN_MAX_BYTES } from './runwayImport';
import { parseRunwaySchedule, RUNWAY_INTERNAL_ID_TITLE, type ScheduleRow } from './runwaySchedule';
import { jiraIssueUrl, youtrackIssueUrl } from './jiraIssue';
import { decodeIssueId, isYouTrackInternalId, type TrackerKind } from './tracker';
import { exportViolations, normaliseTrackerServer, type ExportViolation } from './trackerIdentity';

/** One stored Runway row, as runway_item holds it. */
export interface RunwayExportRow {
  /** Namespaced ticket ID (`yt:…`, `jira:…`), or `sec:`/`note:` + ID. */
  itemId: string;
  kind: 'issue' | 'section' | 'note';
  depth: number;
  /** Section title or note body; null for a ticket. */
  text: string | null;
}

/** What is already known locally about a ticket. Never fetched for the export. */
export interface RunwayExportTicketInfo {
  summary?: string | null;
  resolved?: boolean | null;
}

export interface RunwayExportInput {
  workspaceName: string;
  /** The workspace's tracker and its public base URL (YouTrack server or Jira site); null when not configured. */
  tracker: { kind: TrackerKind; baseUrl: string | null };
  /** The whole Runway, in stored position order. */
  rows: readonly RunwayExportRow[];
  /** Locally known ticket details by stored ID; absent entries are written as the link alone. */
  known?: Readonly<Record<string, RunwayExportTicketInfo | undefined>>;
}

/** Field kinds the Runway Markdown format cannot carry (D1 option (a)). */
export const RUNWAY_EXPORT_OMITTED = ['tracker-priority', 'tracker-dependencies', 'project-associations'] as const;
export type RunwayExportOmission = (typeof RUNWAY_EXPORT_OMITTED)[number];

export const RUNWAY_EXPORT_OMISSION_LABEL: Readonly<Record<RunwayExportOmission, string>> = {
  'tracker-priority': 'tracker priority',
  'tracker-dependencies': 'tracker dependencies and blockers',
  'project-associations': 'workspace project associations',
};

/**
 * Something about one row the reader of the file should know:
 *   ticket-without-link  the ticket was written by its stored identity only:
 *                        as its key (no tracker URL is known), or as its
 *                        stored ID when nothing the importer reads can name
 *                        it (a YouTrack internal ID with no tracker URL, a
 *                        ticket from the other tracker, or an ID that is not a
 *                        ticket ID). A stored ID re-imports as a note.
 *   not-round-trip       the row will not import back exactly as it is stored
 *   too-long-for-import  its text is longer than one import row may be
 */
export type RunwayExportIssue =
  | { code: 'ticket-without-link'; position: number; itemId: string; written: 'key' | 'stored-id'; message: string }
  | { code: 'not-round-trip'; position: number; kind: RunwayExportRow['kind']; message: string }
  | { code: 'too-long-for-import'; position: number; kind: RunwayExportRow['kind']; message: string };

export interface RunwayExportDocument {
  /** UTF-8 Markdown, `\n` line endings, ending with a newline. */
  markdown: string;
  counts: { tickets: number; sections: number; notes: number };
  omitted: RunwayExportOmission[];
  /** How many rows needed the VERM-278 amendment. */
  encoded: { noteBlocks: number; depth4Sections: number };
  issues: RunwayExportIssue[];
  /** Secret-shaped text or credential-source configuration found in the result: the export must be refused. */
  violations: ExportViolation[];
  /** The file's size in UTF-8 bytes, and whether the importer would refuse it as too large. */
  bytes: number;
  exceedsImportLimit: boolean;
}

/** The info string that marks a note block (runwaySchedule.ts NOTE_BLOCK_INFO_RE). */
export const RUNWAY_NOTE_BLOCK_INFO = 'vermilian-note';

const MAX_DEPTH = 4;
const SUMMARY_MAX = 500;

// ---------------------------------------------------------------------------
// Pieces

/** Collapses whitespace so a name or summary stays on its line. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * A heading line. A closing `#` is added when the text itself ends in
 * `#`s after a space (or is only `#`s), which the parser would otherwise
 * strip as a closing sequence.
 */
function headingLine(level: number, text: string): string {
  const closing = /(^|[ \t])#+$/.test(text) ? ' #' : '';
  return `${'#'.repeat(level)} ${text}${closing}`.trimEnd();
}

/**
 * A summary written after a ticket link, so that it never adds a reference
 * on re-import: ticket keys and links in it are escaped with Markdown's own
 * backslash escapes (`READ\-12`, `https\://…`), which render as the original
 * characters.
 */
function escapeSummary(summary: string): string {
  return oneLine(summary)
    .slice(0, SUMMARY_MAX)
    .replace(/(https?):\/\//gi, '$1\\://')
    .replace(/(?<![\w/.-])([A-Za-z][A-Za-z0-9_]*)-([0-9]+)(?![\w-]|\.\d)/g, '$1\\-$2');
}

/** The longest run of `ch` in `text`. */
function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/** A note block: its text verbatim between fences longer than any backtick run in it. */
function noteBlock(text: string, depth: number): string {
  const fence = '`'.repeat(Math.max(3, longestRun(text, '`') + 1));
  return [`${fence}${RUNWAY_NOTE_BLOCK_INFO}${depth > 0 ? ` depth=${depth}` : ''}`, text, fence].join('\n');
}

/** Where an item's content starts, from its first line; null when the line is not a list item. */
function itemContentCol(firstLine: string): number | null {
  const m = /^( *)([-*+]|\d{1,9}[.)])([ \t]+)\S/.exec(firstLine);
  if (!m) return null;
  const spacing = m[3].length;
  return m[1].length + m[2].length + (spacing > 4 ? 1 : spacing);
}

// ---------------------------------------------------------------------------
// What the importer reads back

/** A row as the import plan would store it (importApply.ts planRows). */
type Readback =
  | { kind: 'ticket'; key: string; url: string | null }
  | { kind: 'section'; text: string; depth: number }
  | { kind: 'note'; text: string; depth: number };

function readback(rows: readonly ScheduleRow[]): Readback[] {
  const out: Readback[] = [];
  for (const r of rows) {
    if (r.kind === 'ticket') out.push({ kind: 'ticket', key: r.ticket.key, url: r.ticket.url });
    else if (r.kind === 'section') out.push({ kind: 'section', text: r.text, depth: Math.min(r.depth, MAX_DEPTH) });
    else if (r.text.trim() !== '') out.push({ kind: 'note', text: r.text, depth: Math.min(r.depth, MAX_DEPTH) });
  }
  return out;
}

const sameReadback = (a: Readback, b: Readback) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// The serializer

interface Planned {
  position: number;
  source: RunwayExportRow;
  /** The written lines (no separator). */
  chunk: string;
  /** What the importer must read back for this row. */
  expect: Readback;
  /** Joined to the previous chunk by one newline (same list), not a blank line. */
  tight: boolean;
  /** A note written as itself rather than as a note block. */
  natural: boolean;
  /** Written at the top level: parsing can restart here. */
  topLevel: boolean;
  /** The list item this row leaves open for a nested note: its depth and content column. */
  listAfter: { depth: number; contentCol: number }[];
}

const HEAD = (name: string) => headingLine(2, name);

function joinChunks(head: string, planned: readonly Planned[]): string {
  let out = head;
  for (const p of planned) out += (p.tight ? '\n' : '\n\n') + p.chunk;
  return `${out}\n`;
}

/** Whether `planned` (after a restart point) parses back to exactly its expectations. */
function readsBack(planned: readonly Planned[]): boolean {
  const parsed = parseRunwaySchedule(joinChunks('## Runway', planned));
  const rows = parsed.groups.length === 1 ? readback(parsed.groups[0].rows) : [];
  return rows.length === planned.length && planned.every((p, i) => sameReadback(rows[i], p.expect));
}

/** Whether a line schedules exactly this ticket and adds no reference. */
function schedules(line: string, key: string, url: string | null): boolean {
  const g = parseRunwaySchedule(`## Runway\n\n${line}\n`).groups[0];
  const r = g?.rows[0];
  return g !== undefined && g.rows.length === 1 && g.references.length === 0 && r.kind === 'ticket' && r.ticket.key === key && r.ticket.url === url;
}

/** Text with the only line ending the importer keeps. */
const lineFeeds = (text: string) => text.replace(/\r\n?/g, '\n');

/** Writes one workspace's Runway as Markdown. Never throws on row content. */
export function serializeRunwayMarkdown(input: RunwayExportInput): RunwayExportDocument {
  const name = oneLine(input.workspaceName) || 'Runway';
  const base = input.tracker.baseUrl === null ? null : normaliseTrackerServer(input.tracker.baseUrl);
  const known = input.known ?? {};
  const issues: RunwayExportIssue[] = [];
  const counts = { tickets: 0, sections: 0, notes: 0 };
  const forced = new Set<number>(); // positions whose note must be a block

  const ticketPlan = (row: RunwayExportRow, position: number): Omit<Planned, 'tight' | 'listAfter'> & { linkIssue?: RunwayExportIssue } => {
    const decoded = decodeIssueId(row.itemId);
    const info = known[row.itemId];
    const box = info?.resolved === true ? '[x]' : '[ ]';
    const own = decoded !== null && decoded.kind === input.tracker.kind;
    const internalId = own && decoded.kind === 'youtrack' && isYouTrackInternalId(decoded.localId);
    // An internal ID names a ticket only on its own server, so it is written as a marked link or not at all.
    const internalUrl = internalId && base !== null ? youtrackIssueUrl(base, decoded.localId) : null;
    const internalLink = internalUrl === null ? null : `[${decoded?.localId}](${internalUrl} "${RUNWAY_INTERNAL_ID_TITLE}")`;
    const readable = own && (!internalId || (internalLink !== null && schedules(`- ${box} ${internalLink}`, decoded.localId, internalUrl)));
    if (!decoded || !readable) {
      // No key the importer can read: the stored identity alone, as text.
      const why = !decoded
        ? 'its stored ID is not a YouTrack or Jira ticket ID Vermilian can read'
        : decoded.kind !== input.tracker.kind
          ? `it is a ${decoded.kind === 'jira' ? 'Jira' : 'YouTrack'} ticket on a ${input.tracker.kind === 'jira' ? 'Jira' : 'YouTrack'} workspace`
          : 'it is stored by its YouTrack internal ID, which names a ticket only on its own server, and that server’s address is not known here';
      const chunk = `- ${box} ${row.itemId}`;
      return {
        position,
        source: row,
        chunk,
        expect: { kind: 'note', text: chunk, depth: 0 },
        natural: false,
        topLevel: true,
        linkIssue: {
          code: 'ticket-without-link',
          position,
          itemId: row.itemId,
          written: 'stored-id',
          message: `Row ${position} (${row.itemId}) is written as its stored ID because ${why}; importing the file makes it a note.`,
        },
      };
    }
    const key = decoded.localId;
    const url = internalId ? internalUrl : base === null ? null : decoded.kind === 'jira' ? jiraIssueUrl(base, key) : youtrackIssueUrl(base, key);
    const lead = internalLink ?? url ?? key;
    let chunk = `- ${box} ${lead}`;
    const summary = typeof info?.summary === 'string' ? escapeSummary(info.summary) : '';
    if (summary) {
      const withSummary = `${chunk} — ${summary}`;
      // Keep the summary only when the line still schedules this ticket and adds no reference.
      if (schedules(withSummary, key, url)) chunk = withSummary;
    }
    return {
      position,
      source: row,
      chunk,
      expect: { kind: 'ticket', key, url },
      natural: true,
      topLevel: true,
      linkIssue:
        url === null
          ? {
              code: 'ticket-without-link',
              position,
              itemId: row.itemId,
              written: 'key',
              message: `Row ${position} (${key}) is written as its key alone: this workspace’s tracker URL is not configured, or not known here.`,
            }
          : undefined,
    };
  };

  const build = (): Planned[] => {
    const planned: Planned[] = [];
    const linkIssues: RunwayExportIssue[] = [];
    let restart = 0; // index of the last top-level row: parsing state resets there
    input.rows.forEach((row, i) => {
      const position = i + 1;
      const prev = planned[planned.length - 1];
      const openList = prev?.listAfter ?? [];
      const depth = Math.min(Math.max(0, Math.trunc(row.depth)), MAX_DEPTH);
      let p: Planned;
      if (row.kind === 'issue') {
        const t = ticketPlan(row, position);
        if (t.linkIssue) linkIssues.push(t.linkIssue);
        const tight = prev !== undefined && openList.length > 0;
        p = { ...t, tight, listAfter: t.expect.kind === 'ticket' || t.chunk.startsWith('- ') ? [{ depth: 0, contentCol: 2 }] : [] };
      } else if (row.kind === 'section') {
        const text = oneLine(row.text ?? '');
        p = {
          position,
          source: row,
          chunk: headingLine(depth + 3, text),
          expect: { kind: 'section', text, depth },
          tight: false,
          natural: true,
          topLevel: true,
          listAfter: [],
        };
      } else {
        const text = lineFeeds(row.text ?? '');
        const block: Planned = {
          position,
          source: row,
          chunk: noteBlock(text, depth),
          expect: { kind: 'note', text, depth },
          tight: false,
          natural: false,
          topLevel: true,
          listAfter: [],
        };
        p = block;
        if (!forced.has(position)) {
          let candidate: Planned | null = null;
          const col = itemContentCol(text.split('\n')[0]);
          if (depth === 0) {
            candidate = { ...block, chunk: text, natural: true, listAfter: col === null ? [] : [{ depth: 0, contentCol: col }] };
          } else if (openList.length >= depth) {
            const indent = openList[depth - 1].contentCol;
            const pad = ' '.repeat(indent);
            candidate = {
              ...block,
              chunk: text
                .split('\n')
                .map((l) => (l.trim() === '' ? '' : pad + l))
                .join('\n'),
              tight: true,
              natural: true,
              topLevel: false,
              listAfter: col === null ? openList.slice(0, depth) : [...openList.slice(0, depth), { depth, contentCol: indent + col }],
            };
          }
          if (candidate) {
            const context = planned.slice(candidate.topLevel ? planned.length : restart);
            if (readsBack([...context, candidate])) p = candidate;
          }
        }
      }
      if (p.topLevel) restart = planned.length;
      planned.push(p);
    });
    issues.splice(0, issues.length, ...linkIssues);
    return planned;
  };

  // Build, then read the whole document back. A note that does not come
  // back exactly (or whose neighbour it disturbed) is written as a note block
  // and the document rebuilt; what still differs is reported.
  let planned = build();
  const head = HEAD(name);
  for (let attempt = 0; attempt <= input.rows.length; attempt++) {
    const parsed = parseRunwaySchedule(joinChunks(head, planned));
    const rows = parsed.groups.length === 1 ? readback(parsed.groups[0].rows) : [];
    const bad = planned.findIndex((p, i) => rows[i] === undefined || !sameReadback(rows[i], p.expect));
    const extra = bad === -1 && rows.length !== planned.length;
    if (bad === -1 && !extra) break;
    const at = bad === -1 ? planned.length - 1 : bad;
    const fixable = [at, at + 1, at - 1].map((k) => planned[k]).find((p) => p?.natural && p.source.kind === 'note' && !forced.has(p.position));
    if (fixable) {
      forced.add(fixable.position);
      planned = build();
      continue;
    }
    const p = planned[at];
    issues.push({
      code: 'not-round-trip',
      position: p.position,
      kind: p.source.kind,
      message: `Row ${p.position} and the rows after it may not import back exactly as they are on the Runway.`,
    });
    break;
  }

  for (const p of planned) {
    if (p.source.kind === 'issue') counts.tickets++;
    else if (p.source.kind === 'section') counts.sections++;
    else counts.notes++;
    const text = p.source.text ?? '';
    if (p.source.kind === 'section' && (text !== oneLine(text) || text === '')) {
      issues.push({ code: 'not-round-trip', position: p.position, kind: 'section', message: `Row ${p.position} is a section whose title spans lines or has surrounding spaces; it is written on one line.` });
    }
    if (p.source.kind === 'note' && text !== lineFeeds(text)) {
      issues.push({ code: 'not-round-trip', position: p.position, kind: 'note', message: `Row ${p.position} is a note with carriage returns; its line endings are written as line feeds, the only ones an import keeps.` });
    }
    const writtenDepth = p.expect.kind === 'ticket' ? 0 : p.expect.depth;
    if (p.source.kind !== 'issue' && p.source.depth !== writtenDepth) {
      issues.push({ code: 'not-round-trip', position: p.position, kind: p.source.kind, message: `Row ${p.position} has depth ${p.source.depth}; it is written at depth ${writtenDepth}.` });
    }
    if (p.source.kind === 'issue' && p.source.depth !== 0) {
      issues.push({ code: 'not-round-trip', position: p.position, kind: 'issue', message: `Row ${p.position} is a ticket indented to depth ${p.source.depth}; an import places tickets at depth 0.` });
    }
    if (text.length > RUNWAY_IMPORT_MAX_TEXT * 8) {
      issues.push({ code: 'too-long-for-import', position: p.position, kind: p.source.kind, message: `Row ${p.position} has more text than one imported row may hold (${RUNWAY_IMPORT_MAX_TEXT * 8} characters).` });
    }
  }

  const markdown = joinChunks(head, planned);
  const bytes = new TextEncoder().encode(markdown).length;
  return {
    markdown,
    counts,
    omitted: [...RUNWAY_EXPORT_OMITTED],
    encoded: {
      noteBlocks: planned.filter((p) => p.source.kind === 'note' && !p.natural).length,
      depth4Sections: planned.filter((p) => p.source.kind === 'section' && p.expect.kind === 'section' && p.expect.depth === 4).length,
    },
    issues: issues.sort((a, b) => a.position - b.position),
    violations: exportViolations({ markdown: markdown.split('\n') }),
    bytes,
    exceedsImportLimit: bytes > RUNWAY_MARKDOWN_MAX_BYTES,
  };
}

// ---------------------------------------------------------------------------
// Reading a workspace's Runway for export (main/services/runwayMarkdownExport.ts)

/**
 * Why an export could not be produced. Nothing was written anywhere.
 *   invalid-args       the request is malformed
 *   unknown-workspace  the workspace is not configured on this computer
 *   workspace-locked   an unfinished coordinated operation holds the workspace
 *   state-unavailable  whether it is locked cannot be established (fail closed)
 *   secret             the result holds secret-shaped text, so it is withheld
 *   config-unavailable the workspace configuration could not be read, and nothing here says which workspace this is
 *   read-failed        the Runway could not be read
 */
export type RunwayMarkdownExportErrorCode =
  | 'invalid-args'
  | 'unknown-workspace'
  | 'config-unavailable'
  | 'workspace-locked'
  | 'state-unavailable'
  | 'secret'
  | 'read-failed';

/**
 * Where the workspace's name and tracker came from (VERM-279): its
 * configuration, read now; the last reading this session; or, when there has
 * been none, only what this computer keeps, where the tracker's address is
 * not known (main/services/runwayExportWorkspace.ts).
 */
export type RunwayExportWorkspaceSource = 'configuration' | 'session' | 'local';

export type RunwayMarkdownExportReadResult =
  | { ok: true; workspaceId: string; workspaceName: string; source: RunwayExportWorkspaceSource; document: RunwayExportDocument }
  | { ok: false; code: RunwayMarkdownExportErrorCode; error: string };

/** Request bounds for locally known ticket details, checked in the main process. */
export const RUNWAY_EXPORT_MAX_KNOWN = 20000;
export const RUNWAY_EXPORT_MAX_SUMMARY = 2000;

// ---------------------------------------------------------------------------
// Export Markdown… (VERM-279): runwayMarkdownExport. The main process reads
// and writes the export, shows the native Save As, and writes the file
// through a temporary file and a rename; the Markdown itself never crosses to
// the renderer.

export interface RunwayMarkdownExportArgs {
  /** '' when the view has no workspace because the configuration could not be read: the one this computer last showed. */
  workspaceId: string;
  /** Ticket summaries and resolved state the renderer already holds; never fetched for the export. */
  known?: Record<string, RunwayExportTicketInfo>;
}

export type RunwayMarkdownExportResult =
  | { ok: true; canceled: true }
  | {
      ok: true;
      canceled: false;
      /** The file written: absolute path. */
      path: string;
      /** The `##` heading written, and where the workspace's name and tracker came from. */
      workspaceName: string;
      source: RunwayExportWorkspaceSource;
      counts: RunwayExportDocument['counts'];
      omitted: RunwayExportOmission[];
      issues: RunwayExportIssue[];
      exceedsImportLimit: boolean;
    }
  /** write-failed: the file could not be written; anything already at the path is unchanged. */
  | { ok: false; code: RunwayMarkdownExportErrorCode | 'write-failed'; error: string };

/**
 * The suggested file name: `<workspace>-runway-YYYYMMDD-HHMMSS.md`, in local
 * time, with the workspace name reduced to letters, digits, `.`, `_` and `-`.
 */
export function runwayExportFileName(workspaceName: string, at: Date): string {
  const safe =
    workspaceName
      .normalize('NFC')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80)
      .replace(/[-.]+$/, '') || 'workspace';
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${safe}-runway-${stamp}.md`;
}

/** What the success message says the file left out (D1 option (a)). */
export function omittedSentence(omitted: readonly RunwayExportOmission[]): string {
  if (omitted.length === 0) return '';
  const labels = omitted.map((o) => RUNWAY_EXPORT_OMISSION_LABEL[o]);
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
  return `Not included, because the Runway Markdown format has no place for them: ${list}.`;
}
