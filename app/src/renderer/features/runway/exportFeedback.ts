// Export Markdown… feedback (VERM-279): what the person is told after an
// export, and the ticket details sent with it. Pure, unit-tested.

import { omittedSentence, type RunwayExportWorkspaceSource, type RunwayExportTicketInfo, type RunwayMarkdownExportResult } from '../../../shared/runwayMarkdownExport';
import type { RunwayTicketsResult } from '../../../shared/runwayTicket';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type ExportFeedback =
  | { kind: 'success'; title: string; text: string; details: string[] }
  | { kind: 'failure'; title: string; text: string };

/** What a file written without the workspace configuration holds instead; '' when it was read (VERM-279). */
function sourceSentence(source: RunwayExportWorkspaceSource, workspaceName: string): string {
  switch (source) {
    case 'configuration':
      return '';
    case 'session':
      return `The workspace configuration in YouTrack could not be read, so the name “${workspaceName}” and the ticket links are as they were read earlier in this session.`;
    case 'local':
      return `The workspace configuration in YouTrack could not be read, and has not been since Vermilian started. Tickets are written as keys without links, because the tracker’s address is not known here, and the heading is ${
        workspaceName ? `“${workspaceName}”, the name last saved on this computer` : '“Runway”, because the workspace’s name is not known here'
      }.`;
  }
}

/** The message for a finished export; null for a cancelled one, which is not an error and says nothing. */
export function exportFeedback(result: RunwayMarkdownExportResult): ExportFeedback | null {
  if (!result.ok) return { kind: 'failure', title: 'The Runway was not exported', text: result.error };
  if (result.canceled) return null;
  const { tickets, sections, notes } = result.counts;
  // With the tracker's address unknown every ticket is a key; the source sentence says so once.
  const issues = result.source === 'local' ? result.issues.filter((i) => !(i.code === 'ticket-without-link' && i.written === 'key')) : result.issues;
  const details = [sourceSentence(result.source, result.workspaceName), omittedSentence(result.omitted), ...issues.map((i) => i.message)];
  if (result.exceedsImportLimit) details.push('The file is larger than 1 MiB, the most an import accepts, so it cannot be imported again as it is.');
  return {
    kind: 'success',
    title: 'Runway exported as Markdown',
    text: `${plural(tickets, 'ticket', 'tickets')}, ${plural(sections, 'section', 'sections')} and ${plural(notes, 'note', 'notes')} written to ${result.path}`,
    details: details.filter((d) => d !== ''),
  };
}

/**
 * The summaries and resolved state the Runway view already read, by stored
 * ID: sent with the export so the file can name each ticket. Nothing is
 * fetched for it; with no read (the tracker unreachable) it is empty and the
 * file has the links alone.
 */
export function knownTickets(read: RunwayTicketsResult | undefined): Record<string, RunwayExportTicketInfo> {
  if (!read?.ok) return {};
  const out: Record<string, RunwayExportTicketInfo> = {};
  for (const t of read.tickets) if (t.state === 'resolved') out[t.itemId] = { summary: t.issue.summary, resolved: t.issue.resolved !== null };
  return out;
}
