// The YouTrack backend as a TrackerProvider (VERM-27, ADR-0011).
//
// A thin binding: every method delegates to the YouTrack REST client with the
// connection's URL and token, unchanged. The client itself (api/youtrack.ts)
// is not modified, and callers pass the `youtrack` export of api/client.ts so
// the e2e fake stands in exactly as before.
//
// Operations only YouTrack has today — the worklog-type list, issue creation,
// and the recommendation and stand-up queries — sit on YouTrackProvider
// rather than on the backend-neutral interface.

import type * as YouTrackClient from '../api/youtrack';
import type { WritableTrackerProvider } from '../../shared/tracker';
import type { BoardIssue } from '../../shared/workspace';
import type { YouTrackProjectMetadata } from '../../shared/youtrackProjectFields';
import type { StandupPlan } from '../../shared/youtrackStandup';

export interface YouTrackProvider extends WritableTrackerProvider {
  readonly kind: 'youtrack';
  getWorklogTypes(): Promise<string[]>;
  /** Whether time tracking is on for the issue's project (VERM-290). */
  getIssueTimeTrackingEnabled(issueId: string): Promise<boolean>;
  createIssue(payload: YouTrackClient.CreateIssuePayload): Promise<YouTrackClient.CreateIssueResult>;
  getIssuesForRecommendation(issueIds: string[]): Promise<YouTrackClient.RecommendationIssue[]>;
  /** A project's own field configuration (VERM-114); the Priority order is read from the same call. */
  getProjectFieldMetadata(projectShortName: string): Promise<YouTrackProjectMetadata>;
  getIssuesForStandup(plan: Pick<StandupPlan, 'projects'>, cutoffMs: number): Promise<YouTrackClient.StandupIssues>;
  /** Runway tickets by ID, one query (VERM-84); fails whole if one ID is unknown. */
  getIssuesByIds(issueIds: readonly string[]): Promise<BoardIssue[]>;
  /** One issue as a board row (VERM-84). */
  getBoardIssue(issueId: string): Promise<BoardIssue>;
}

export function createYouTrackProvider(
  client: typeof YouTrackClient,
  url: string,
  token: string,
): YouTrackProvider {
  return {
    kind: 'youtrack',
    getCurrentUser: () => client.getCurrentUser(url, token),
    getProjects: () => client.getProjects(url, token),
    getIssues: (projectShortName, includeResolved) =>
      client.getIssues(url, token, projectShortName, includeResolved),
    searchIssues: (projectShortNames, query) => client.searchIssues(url, token, projectShortNames, query),
    getIssueDetail: (issueId) => client.getIssueDetail(url, token, issueId),
    // The project's own Priority bundle, in its order (VERM-92).
    getPriorityValues: (projectShortName) => client.getPriorityOrder(url, token, projectShortName),
    getLinkTypes: () => client.getLinkTypes(url, token),
    patchIssue: (issueId, field, value) => client.patchIssue(url, token, issueId, field, value),
    postComment: (issueId, text) => client.postComment(url, token, issueId, text),
    moveIssue: (issueId, targetProjectId) => client.moveIssue(url, token, issueId, targetProjectId),
    deleteIssue: (issueId) => client.deleteIssue(url, token, issueId),
    postWorklog: (issueId, minutes, worklogType) =>
      client.postWorklog(url, token, issueId, minutes, worklogType),
    getWorklogTypes: () => client.getWorklogTypes(url, token),
    getIssueTimeTrackingEnabled: (issueId) => client.getIssueTimeTrackingEnabled(url, token, issueId),
    createIssue: (payload) => client.createIssue(url, token, payload),
    getIssuesForRecommendation: (issueIds) => client.getIssuesForRecommendation(url, token, issueIds),
    getProjectFieldMetadata: (projectShortName) => client.getProjectFieldMetadata(url, token, projectShortName),
    getIssuesForStandup: (plan, cutoffMs) => client.getIssuesForStandup(url, token, plan, cutoffMs),
    getIssuesByIds: (issueIds) => client.getIssuesByIds(url, token, issueIds),
    getBoardIssue: (issueId) => client.getBoardIssue(url, token, issueId),
  };
}
