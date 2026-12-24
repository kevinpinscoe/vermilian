// Why a worklog was refused, in plain English (VERM-290). Pure: shared by the
// timer's stop dialog and the held-time dialog.
import type { WorklogRefusalReason } from './ipc';

export function worklogRefusalText(r: { reason?: WorklogRefusalReason; error: string }): string {
  switch (r.reason) {
    case 'time-tracking-off':
      return "Time tracking is turned off for this ticket's YouTrack project, so YouTrack does not accept worklogs for it. Nothing was logged.";
    case 'forbidden':
      return 'YouTrack refused the worklog (HTTP 403). Your account may not be allowed to add work items to this ticket, or time tracking may be off for its project. Nothing was logged.';
    default:
      return `YouTrack refused the worklog (${r.error}). Nothing was logged.`;
  }
}
