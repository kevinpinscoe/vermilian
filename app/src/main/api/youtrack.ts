// YouTrack REST client (main process). Modern `/api` namespace only (ADR-0005).
// Custom-field payload shapes per the hosted scripts:
//   enum   → SingleEnumIssueCustomField  value: { name }
//   status → StateIssueCustomField       value: { name }
//   date   → DateIssueCustomField        value: <ms-epoch>  (number, not object)
//   text   → SimpleIssueCustomField      value: <string>

export interface YouTrackError {
  status?: number;
  message: string;
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, '');
}

async function request<T>(
  url: string,
  token: string,
  pathAndQuery: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${normalizeBase(url)}${pathAndQuery}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as {
        error_description?: string;
        error?: string;
        message?: string;
        description?: string;
        error_children?: Array<{ message?: string; description?: string }>;
      };
      // YouTrack returns the most useful message in different fields depending on version/endpoint
      const candidate =
        body.error_description ||
        body.message ||
        body.description ||
        body.error_children?.[0]?.description ||
        body.error_children?.[0]?.message ||
        body.error ||
        message;
      if (candidate) message = candidate;
    } catch {
      // non-JSON error body; keep statusText
    }
    const err: YouTrackError = { status: res.status, message };
    throw err;
  }
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as unknown as T;
  }
  return (await res.json()) as T;
}

interface MeResponse {
  login: string;
  name?: string;
  fullName?: string;
}

export async function getCurrentUser(url: string, token: string): Promise<string> {
  const me = await request<MeResponse>(
    url,
    token,
    '/api/users/me?fields=login,name,fullName',
  );
  return me.fullName || me.name || me.login;
}

interface WorkItemType {
  id: string;
  name: string;
}

export async function getWorklogTypes(url: string, token: string): Promise<string[]> {
  try {
    const types = await request<WorkItemType[]>(
      url,
      token,
      '/api/admin/timeTrackingSettings/workItemTypes?fields=id,name',
    );
    const names = types.map((t) => t.name).filter((n): n is string => Boolean(n));
    return names.length ? names : ['Development'];
  } catch {
    return ['Development'];
  }
}

// --- Projects ---

export interface YouTrackProject {
  id: string;
  name: string;
  shortName: string;
}

export async function getProjects(url: string, token: string): Promise<YouTrackProject[]> {
  const projects = await request<Array<YouTrackProject & { archived?: boolean }>>(
    url,
    token,
    '/api/admin/projects?fields=id,name,shortName,archived&$top=1000',
  );
  // Archived projects still appear via /api/admin/projects but cannot be used in a
  // `project:` search query — YouTrack rejects them with a 400 ("isn't used for the
  // project field"). Exclude them so they never reach a board, workspace assignment,
  // or issue query. (Templates remain — they are queryable.)
  return projects
    .filter((p) => !p.archived)
    .map(({ id, name, shortName }) => ({ id, name, shortName }));
}

/**
 * A project's own field configuration (VERM-114): every custom field with its
 * values (and whether each resolves the issue), its default and whether it
 * may be empty, from one read. Readable by any user who can read the project.
 * The Priority order (VERM-92) and the stand-up Status mapping both come from
 * this one reader.
 */
export async function getProjectFieldMetadata(url: string, token: string, projectShortName: string): Promise<YouTrackProjectMetadata> {
  const fields = await request<unknown>(
    url,
    token,
    `/api/admin/projects/${encodeURIComponent(projectShortName)}/customFields` +
      `?fields=${YOUTRACK_PROJECT_FIELDS_SELECTION}&$top=200`,
  );
  return parseYouTrackProjectFields(fields);
}

/**
 * A project's Priority values in its own bundle's order (VERM-92); [] when it
 * has no Priority field. Read through getProjectFieldMetadata.
 */
export async function getPriorityOrder(url: string, token: string, projectShortName: string): Promise<string[]> {
  return (await getProjectFieldMetadata(url, token, projectShortName)).priorityOrder;
}

/**
 * Every issue link type on the server, with each side's wording (VERM-96),
 * for choosing a workspace's prerequisite link types. Readable by any user.
 */
export async function getLinkTypes(url: string, token: string): Promise<TrackerLinkType[]> {
  const raw = await request<unknown>(url, token, '/api/issueLinkTypes?fields=name,directed,sourceToTarget,targetToSource&$top=200');
  return mapYouTrackLinkTypes(raw);
}

// --- Issues ---

interface RawCustomField {
  name: string;
  $type: string;
  value: unknown;
  /** The project custom field, for the prototype ID the tracker reports (VERM-227). */
  projectCustomField?: { field?: { id?: unknown } | null } | null;
}

// Native YouTrack Epic → Subtask relationship (VERM-7). A "Subtask" issue-link
// bucket appears in both the OUTWARD and INWARD direction on every issue, and
// which bucket the epic/child relationship lands in is NOT reliable evidence
// of which side is the parent — confirmed against production data 2026-09-16:
// four of VERM-3's five subtasks carry the expected INWARD link back to it,
// but the fifth (VERM-4) carries an OUTWARD "Subtask" link *to* VERM-3, i.e.
// authored in the reverse direction. Resolution below therefore keys off the
// linked issue's own Type field being "Epic", checked across both direction
// buckets, never off which bucket it happened to land in. See
// docs/adr/0008-master-plan-storage.md and PLAN.md § "Design decisions".
interface RawIssue {
  id: string;
  idReadable: string;
  summary: string;
  resolved: number | null;
  customFields: RawCustomField[];
  links?: RawIssueLink[];
}

import { mapYouTrackLinkTypes, type TrackerLinkType } from '../../shared/workspacePrerequisites';
import type { ArticleFetch } from '../services/masterPlan';
import type { BoardIssue, IssueDetail, ParentEpic } from '../../shared/workspace';
import type { IssueFieldRef } from '../../shared/affectedHost';
import { buildIssueIdsQuery, buildIssueSearchQuery } from '../../shared/search';
import { isValidLocalId } from '../../shared/tracker';
import { WORKSPACE_ARTICLE_PREFIX, workspaceArticleTitle } from '../../shared/workspaceArticle';
import { CONFIG_ARTICLE_TITLE, JIRA_PROFILE_ARTICLE_TITLE } from '../../shared/workspaceMigration';
import { STORAGE_MARKER_TITLE } from '../../shared/storageActivation';
import { parseYouTrackProjectFields, YOUTRACK_PROJECT_FIELDS_SELECTION, type DateTimeEnteredIssueType, type YouTrackProjectMetadata } from '../../shared/youtrackProjectFields';
import { buildStandupQuery, standupGroupFor, type StandupPlan } from '../../shared/youtrackStandup';
import { mapYouTrackLinks, type RawIssueLink } from './youtrackLinks';
import {
  FIELD_DEFS,
  FIELD_KEYS,
  CREATABLE_FIELD_DEFS,
  getFieldDef,
  toYouTrackValue,
  type FieldDef,
  type FieldKey,
  type BoardIssueFields,
} from '../../shared/fields';

// links(...) is embedded in the same bounded per-project request the board/
// candidate queries already make — no per-card N+1 (VERM-7 PLAN.md § "Fetch
// shape"). The linked issue's customFields are fetched only so its Type name
// can be read for parent-Epic resolution below; its `resolved` and the link
// type's wording and direction feed the provider-neutral links (VERM-94).
const ISSUE_FIELDS =
  'id,idReadable,summary,resolved,customFields(name,$type,value(id,name,isResolved,login),projectCustomField(field(id))),' +
  'links(direction,linkType(name,sourceToTarget,targetToSource,directed),' +
  'issues(id,idReadable,summary,resolved,customFields(name,value(name))))';

function parseFieldStringValue(field: RawCustomField): string | null {
  if (field.value === null || field.value === undefined) return null;
  if (typeof field.value === 'string') return field.value;
  if (typeof field.value === 'object') {
    const obj = field.value as Record<string, unknown>;
    const n = obj['name'];
    if (typeof n === 'string') return n;
    const t = obj['text'];
    if (typeof t === 'string') return t;
  }
  return null;
}

function parseFieldNumberValue(field: RawCustomField): number | null {
  if (typeof field.value === 'number') return field.value;
  return null;
}

// Resolves by name AND $type, not name alone — the live instance carries
// duplicate-name prototypes (e.g. two "Status" fields, one StateIssueCustomField
// attached everywhere and one orphaned text prototype attached to nothing).
function extractFieldValue(fields: RawCustomField[], def: FieldDef): string | number | null {
  const raw =
    fields.find((f) => f.name === def.ytName && f.$type === def.$type) ??
    { name: def.ytName, $type: def.$type, value: null };
  if (def.wire === 'user') {
    const val = raw.value as Record<string, unknown> | null;
    return typeof val?.['login'] === 'string' ? (val['login'] as string) : null;
  }
  if (def.wire === 'date' || def.wire === 'integer') return parseFieldNumberValue(raw);
  return parseFieldStringValue(raw);
}

function extractFields(fields: RawCustomField[]): BoardIssueFields {
  const result = {} as Record<FieldKey, string | number | null>;
  for (const key of FIELD_KEYS) {
    result[key] = extractFieldValue(fields, getFieldDef(key));
  }
  return result as unknown as BoardIssueFields;
}

// Reads the "Type" custom field's value name off any customFields array —
// the primary issue's own, or a linked issue's inside a links() bucket, both
// of which share the same wire shape. Missing customFields, a missing Type
// entry, or a malformed/empty value all resolve to null rather than throwing
// — an issue with no readable Type is simply never treated as an Epic.
function typeNameOf(customFields: RawCustomField[] | undefined): string | null {
  const typeField = customFields?.find((f) => f.name === 'Type');
  return typeField ? parseFieldStringValue(typeField) : null;
}

// See the RawIssueLink comment above for why direction is not trusted.
// Collects every Epic-typed issue across both direction buckets of every
// Subtask-type link before picking one, rather than returning the first
// bucket that happens to contain one — the Subtask link type does not forbid
// an issue from carrying more than one such link, so resolution must not
// depend on which bucket (or which of several) the API happened to return
// first. Ties (more than one Epic-typed parent) are broken by idReadable —
// an arbitrary but now deterministic and documented choice, never "whichever
// direction bucket landed first."
function resolveParentEpic(links: RawIssueLink[] | undefined): ParentEpic | null {
  if (!links) return null;
  const epics: ParentEpic[] = [];
  for (const link of links) {
    if (link.linkType?.name !== 'Subtask') continue;
    for (const linked of link.issues) {
      if (typeNameOf(linked.customFields) === 'Epic') {
        epics.push({ id: linked.id, idReadable: linked.idReadable, summary: linked.summary });
      }
    }
  }
  if (epics.length === 0) return null;
  epics.sort((a, b) => (a.idReadable < b.idReadable ? -1 : a.idReadable > b.idReadable ? 1 : 0));
  return epics[0];
}

// Each single-value enum field with the identity YouTrack reports for it
// (VERM-227): the Runway's Affected host column finds its field by that ID.
function fieldRefsOf(fields: RawCustomField[]): IssueFieldRef[] {
  return fields
    .filter((f) => f.$type === 'SingleEnumIssueCustomField' && typeof f.name === 'string')
    .map((f) => {
      const id = f.projectCustomField?.field?.id;
      const v = f.value as { id?: unknown; name?: unknown } | null | undefined;
      return {
        name: f.name,
        type: f.$type,
        prototypeId: typeof id === 'string' && id ? id : null,
        value: v && typeof v.name === 'string' ? { id: typeof v.id === 'string' ? v.id : null, name: v.name } : null,
      };
    });
}

function rawToBoardIssue(issue: RawIssue): BoardIssue {
  return {
    id: issue.id,
    idReadable: issue.idReadable,
    summary: issue.summary,
    resolved: issue.resolved ?? null,
    fields: extractFields(issue.customFields ?? []),
    fieldRefs: fieldRefsOf(issue.customFields ?? []),
    parentEpic: resolveParentEpic(issue.links),
    // An Epic issue is a container, never itself a Choose-next candidate
    // (VERM-7 review finding, 2026-09-16) — read from the issue's own Type
    // field, which ISSUE_FIELDS already fetches as an ordinary custom field.
    isEpic: typeNameOf(issue.customFields) === 'Epic',
    // Absent when the response carried no links at all: not read, never "none".
    links: issue.links === undefined ? undefined : mapYouTrackLinks(issue.links),
  };
}

export async function getIssues(
  url: string,
  token: string,
  projectShortName: string,
  _includeResolved = false, // reserved for future server-side filtering
): Promise<BoardIssue[]> {
  // An empty/whitespace short name would produce `project: ` — a query YouTrack
  // can't parse (400). Guard it rather than round-trip a guaranteed failure.
  if (!projectShortName?.trim()) return [];
  const query = encodeURIComponent(`project: ${projectShortName}`);
  const raw = await request<RawIssue[]>(
    url,
    token,
    `/api/issues?fields=${ISSUE_FIELDS}&query=${query}&$top=1000`,
  );
  return raw.map(rawToBoardIssue);
}

// Free-text issue search, scoped to one or more projects (the active project,
// or every project in the active workspace). Returns at most 50 matches (ranked
// by YouTrack relevance) so the results dropdown stays bounded.
export async function searchIssues(
  url: string,
  token: string,
  projectShortNames: string[],
  userQuery: string,
): Promise<BoardIssue[]> {
  const q = buildIssueSearchQuery(projectShortNames, userQuery);
  if (!q) return [];
  const query = encodeURIComponent(q);
  const raw = await request<RawIssue[]>(
    url,
    token,
    `/api/issues?fields=${ISSUE_FIELDS}&query=${query}&$top=50`,
  );
  return raw.map(rawToBoardIssue);
}

// --- Runway tickets by ID (VERM-84) ---

// One query for a batch of IDs (shared/search.ts buildIssueIdsQuery). YouTrack
// answers 400 for the whole query when one ID does not exist; the caller then
// reads each one on its own.
export async function getIssuesByIds(url: string, token: string, issueIds: readonly string[]): Promise<BoardIssue[]> {
  const q = buildIssueIdsQuery(issueIds);
  if (!q) return [];
  const raw = await request<RawIssue[]>(
    url,
    token,
    `/api/issues?fields=${ISSUE_FIELDS}&query=${encodeURIComponent(q)}&$top=${issueIds.length}`,
  );
  return raw.map(rawToBoardIssue);
}

// One issue as a board row. Rejects with { status: 404 } for an ID the
// credential cannot see or that does not exist.
export async function getBoardIssue(url: string, token: string, issueId: string): Promise<BoardIssue> {
  if (!isValidLocalId('youtrack', issueId)) {
    throw { message: `Invalid YouTrack issue ID: ${JSON.stringify(issueId)}` } satisfies YouTrackError;
  }
  return rawToBoardIssue(await request<RawIssue>(url, token, `/api/issues/${issueId}?fields=${ISSUE_FIELDS}`));
}

// --- Issue detail (all fields including Notes, Date time entered) ---

// No links(...) here — the task detail panel does not display parentEpic
// (VERM-7 review finding, 2026-09-16: fetching it was pure unused payload on
// every single-issue detail open). Add it back only alongside an actual UI
// consumer in the detail panel.
const DETAIL_FIELDS =
  'id,idReadable,summary,resolved,project(id,name,shortName),' +
  'customFields(name,$type,value(name,isResolved,text,login))';

interface RawIssueDetail extends RawIssue {
  project: { id: string; name: string; shortName: string };
}

export async function getIssueDetail(
  url: string,
  token: string,
  issueId: string,
): Promise<IssueDetail> {
  const raw = await request<RawIssueDetail>(
    url,
    token,
    `/api/issues/${issueId}?fields=${DETAIL_FIELDS}`,
  );
  return {
    id: raw.id,
    idReadable: raw.idReadable,
    summary: raw.summary,
    resolved: raw.resolved ?? null,
    project: raw.project,
    fields: extractFields(raw.customFields ?? []),
    // Not fetched here — see the DETAIL_FIELDS comment above.
    parentEpic: null,
    isEpic: typeNameOf(raw.customFields) === 'Epic',
  };
}

// --- Patch a single field on an issue ---

export async function patchIssue(
  url: string,
  token: string,
  issueId: string,
  field: string,
  value: string | number | null,
): Promise<void> {
  if (field === 'summary') {
    await request(url, token, `/api/issues/${issueId}?fields=id`, {
      method: 'POST',
      body: JSON.stringify({ summary: value }),
    });
    return;
  }

  const def = FIELD_DEFS[field as FieldKey];
  if (!def) throw new Error(`Unknown field: ${field}`);

  await request(url, token, `/api/issues/${issueId}?fields=id`, {
    method: 'POST',
    body: JSON.stringify({
      customFields: [{ name: def.ytName, $type: def.$type, value: toYouTrackValue(def, value) }],
    }),
  });
}

// --- Recommendation fetch (VERM-8) ---
// A fresh, bounded fetch by exact id list — never reused from the board
// cache (BoardIssue has no `description`) and never a project-wide query.
// See PLAN.md § "Data scope".

export interface RecommendationLinkedIssue {
  idReadable: string;
  summary: string;
  status: string | null;
}

export interface RecommendationLink {
  linkType: string;
  direction: 'OUTWARD' | 'INWARD' | 'BOTH';
  issues: RecommendationLinkedIssue[];
}

export interface RecommendationIssue {
  id: string;
  idReadable: string;
  summary: string;
  description: string | null;
  status: string | null;
  priority: string | null;
  links: RecommendationLink[];
}

const RECOMMENDATION_FIELDS =
  'id,idReadable,summary,description,resolved,customFields(name,$type,value(name)),' +
  'links(direction,linkType(name),issues(id,idReadable,summary,customFields(name,value(name))))';

interface RawRecommendationIssue extends RawIssue {
  description: string | null;
}

// Linked issues' customFields carry no $type (same shape as ISSUE_FIELDS's
// links() embed above), so extractFields' name+$type match can't be reused
// here — this mirrors typeNameOf's name-only lookup, generalized to any
// field name.
function fieldStringByName(customFields: RawCustomField[] | undefined, name: string): string | null {
  const field = customFields?.find((f) => f.name === name);
  return field ? parseFieldStringValue(field) : null;
}

function rawToRecommendationIssue(raw: RawRecommendationIssue): RecommendationIssue {
  const fields = extractFields(raw.customFields ?? []);
  return {
    id: raw.id,
    idReadable: raw.idReadable,
    summary: raw.summary,
    description: raw.description ?? null,
    status: fields.status,
    priority: fields.priority,
    links: (raw.links ?? []).map((link) => ({
      linkType: link.linkType.name,
      direction: link.direction,
      issues: link.issues.map((li) => ({
        idReadable: li.idReadable,
        summary: li.summary,
        status: fieldStringByName(li.customFields, 'Status'),
      })),
    })),
  };
}

// Fetches exactly the given ids — one request per id (never a project-wide
// query), bounded by the caller to the ≤7 currently displayed candidates.
export async function getIssuesForRecommendation(
  url: string,
  token: string,
  issueIds: string[],
): Promise<RecommendationIssue[]> {
  if (!issueIds.length) return [];
  const raws = await Promise.all(
    issueIds.map((id) =>
      request<RawRecommendationIssue>(url, token, `/api/issues/${id}?fields=${RECOMMENDATION_FIELDS}`),
    ),
  );
  return raws.map(rawToRecommendationIssue);
}

// --- Comments ---
// No comment-posting function existed before VERM-8 — every comment on
// record so far was posted by hand outside the app. Used only by the
// recommendation audit-comment path (main/ipc.ts's postRecommendationAudit
// handler), which never calls this except after a confirmed user choice.
export async function postComment(
  url: string,
  token: string,
  issueId: string,
  text: string,
): Promise<void> {
  await request<unknown>(url, token, `/api/issues/${issueId}/comments?fields=id`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

// --- Move issue to another project ---

export async function moveIssue(
  url: string,
  token: string,
  issueId: string,
  targetProjectId: string,
): Promise<void> {
  await request(url, token, `/api/issues/${issueId}?fields=id`, {
    method: 'POST',
    body: JSON.stringify({ project: { id: targetProjectId } }),
  });
}

// --- Create issue ---

export interface CreateIssuePayload {
  projectId: string;
  summary: string;
  status: string | null;
  priority: string | null;
  category: string | null;
  dueDate: number | null;
  ticket: string | null;
  ticketLink: string | null;
  relatedLink: string | null;
  notes: string | null;
  repoUrl: string | null;
  /**
   * The issue-level `$type` to send the automatic `Date time entered`
   * timestamp with, taken from the selected project's own field definition
   * (VERM-115, services/createTask.ts). Omitted or null: the field is not sent.
   */
  dateTimeEnteredType?: DateTimeEnteredIssueType | null;
}

export interface CreateIssueResult {
  id: string;
  idReadable: string;
}

export async function createIssue(
  url: string,
  token: string,
  payload: CreateIssuePayload,
): Promise<CreateIssueResult> {
  // Only include fields with actual values — sending null with a mismatched $type triggers
  // a YouTrack "type mismatch" error even when the value is null. Date fields use an explicit
  // null/undefined check (0 would be a legitimate, if unlikely, epoch value); every other
  // creatable field uses a truthy check, matching the payload's own empty-string-means-unset
  // convention.
  const payloadValues = payload as unknown as Record<string, string | number | null>;
  const customFields: Array<{ name: string; $type: string; value: unknown }> = [];

  for (const def of CREATABLE_FIELD_DEFS) {
    const value = payloadValues[def.key];
    const include = def.wire === 'date' ? value !== null && value !== undefined : Boolean(value);
    if (!include) continue;
    customFields.push({ name: def.ytName, $type: def.$type, value: toYouTrackValue(def, value) });
  }
  if (payload.dateTimeEnteredType) {
    customFields.push({ name: 'Date time entered', $type: payload.dateTimeEnteredType, value: Date.now() });
  }

  return request<CreateIssueResult>(url, token, '/api/issues?fields=id,idReadable', {
    method: 'POST',
    body: JSON.stringify({
      summary: payload.summary,
      project: { id: payload.projectId },
      customFields,
    }),
  });
}

// --- Delete issue ---

export async function deleteIssue(url: string, token: string, issueId: string): Promise<void> {
  await request<unknown>(url, token, `/api/issues/${issueId}`, { method: 'DELETE' });
}

// --- Worklog ---

export async function postWorklog(
  url: string,
  token: string,
  issueId: string,
  minutes: number,
  worklogType: string,
): Promise<void> {
  // Unlike other bundle-backed fields, this instance's timeTracking/workItems
  // endpoint rejects a name-only { name } reference: "YouTrack is unable to
  // locate an WorkItemType-type entity unless its ID is also provided." Resolve
  // the configured type name to its id first.
  //
  // A failure here happens before the worklog is sent, so the caller knows
  // nothing was logged (VERM-168): it is marked notSent, never mistaken for a
  // lost answer to the POST below.
  let types: WorkItemType[];
  try {
    types = await request<WorkItemType[]>(
      url,
      token,
      '/api/admin/timeTrackingSettings/workItemTypes?fields=id,name',
    );
  } catch (e) {
    const err = e as { status?: number; message?: string };
    throw { status: err.status, message: err.message ?? 'Could not read the work item types.', notSent: true };
  }
  const type = types.find((t) => t.name === worklogType);

  await request<unknown>(
    url,
    token,
    `/api/issues/${issueId}/timeTracking/workItems?fields=id`,
    {
      method: 'POST',
      body: JSON.stringify({
        duration: { minutes },
        date: Date.now(),
        type: type ? { id: type.id } : { name: worklogType },
      }),
    },
  );
}

// Whether time tracking is on for an issue's project (VERM-290). Read only to
// explain a refused worklog: a 403 alone does not prove time tracking is off.
// An answer without the setting is an error, never a guess.
export async function getIssueTimeTrackingEnabled(url: string, token: string, issueId: string): Promise<boolean> {
  const issue = await request<{ project?: { id?: string } | null }>(url, token, `/api/issues/${issueId}?fields=project(id)`);
  const projectId = issue.project?.id;
  if (!projectId) throw new Error('The issue\'s project could not be read.');
  const settings = await request<{ enabled?: unknown }>(
    url,
    token,
    `/api/admin/projects/${projectId}/timeTrackingSettings?fields=enabled`,
  );
  if (typeof settings.enabled !== 'boolean') throw new Error('The project\'s time-tracking setting could not be read.');
  return settings.enabled;
}

// --- Stand-up issue fetch ---

export interface StandupTask {
  idReadable: string;
  summary: string;
  status: string;
  priority: string | null;
  notes: string | null;
  updatedMs: number;
  loggedMinutesToday: number;
}

interface StandupRawIssue {
  id: string;
  idReadable: string;
  summary: string;
  updated: number;
  project?: { shortName?: string } | null;
  customFields: RawCustomField[];
  timeTracking?: {
    workItems?: Array<{
      date: number;
      duration: { minutes: number };
    }>;
  };
}

const STANDUP_FIELDS =
  'id,idReadable,summary,updated,project(shortName),' +
  'customFields(name,$type,value(name,isResolved)),' +
  'timeTracking(workItems(date,duration(minutes)))';

export interface StandupIssues {
  done: StandupTask[];
  inProgress: StandupTask[];
  blocked: StandupTask[];
}

/**
 * The issues a stand-up (and Daily Review) reports, grouped by the plan
 * (VERM-114, shared/youtrackStandup.ts). The query names only each project's
 * own Status values, and each issue is grouped by the same mapping, so a
 * hard-coded status name can never reach YouTrack. Done issues older than the
 * cutoff are dropped.
 */
// Stand-up results are read page by page until a short page proves there
// are no more (VERM-114 review). One bounded `$top=500` request used to drop
// everything past the first 500 matches without saying so, which could hide a
// blocked or in-progress ticket from a busy workspace. There is no fixed cap:
// old completed tickets match the query too (the report's cutoff is applied
// after the read), so a workspace with years of history must still produce
// today's small report.
export const STANDUP_PAGE_SIZE = 100;

async function fetchAllStandupIssues(url: string, token: string, queryText: string): Promise<StandupRawIssue[]> {
  const all: StandupRawIssue[] = [];
  // An issue can move between pages while they are read (its position shifts
  // when another issue changes); each one is kept once, at its first sighting.
  const seen = new Set<string>();
  for (let skip = 0; ; skip += STANDUP_PAGE_SIZE) {
    const batch = await request<StandupRawIssue[]>(
      url,
      token,
      `/api/issues?fields=${STANDUP_FIELDS}&query=${encodeURIComponent(queryText)}` +
        `&$top=${STANDUP_PAGE_SIZE}&$skip=${skip}`,
    );
    let added = 0;
    for (const issue of batch) {
      if (seen.has(issue.idReadable)) continue;
      seen.add(issue.idReadable);
      all.push(issue);
      added++;
    }
    if (batch.length < STANDUP_PAGE_SIZE) return all;
    // A full page with nothing new means the server is not advancing through
    // the results (it is ignoring $skip, or returning one page again): stop
    // rather than loop forever or show an incomplete stand-up.
    if (added === 0) {
      const err: YouTrackError = {
        status: 0,
        message: `YouTrack returned the same page of results again (from result ${skip + 1}), so the stand-up was stopped rather than shown incomplete.`,
      };
      throw err;
    }
  }
}

export async function getIssuesForStandup(
  url: string,
  token: string,
  plan: Pick<StandupPlan, 'projects'>,
  cutoffMs: number,
): Promise<StandupIssues> {
  const empty: StandupIssues = { done: [], inProgress: [], blocked: [] };
  const queryText = buildStandupQuery(plan);
  if (!queryText) return empty;

  const raw = await fetchAllStandupIssues(url, token, queryText);

  const todayStart = (() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  })();

  for (const issue of raw) {
    const shortName = issue.project?.shortName ?? issue.idReadable.replace(/-\d+$/, '');
    const projectPlan = plan.projects.find((p) => p.shortName === shortName);
    if (!projectPlan) continue;
    const statusField = (issue.customFields ?? []).find((f) => f.name === projectPlan.statusField);
    const status = statusField ? parseFieldStringValue(statusField) : null;
    const group = standupGroupFor(plan, shortName, status);
    if (!group) continue;
    const fields = extractFields(issue.customFields ?? []);
    const loggedMinutesToday = (issue.timeTracking?.workItems ?? [])
      .filter((wi) => wi.date >= todayStart)
      .reduce((acc, wi) => acc + (wi.duration?.minutes ?? 0), 0);
    const task: StandupTask = {
      idReadable: issue.idReadable,
      summary: issue.summary,
      status: status ?? '',
      priority: fields.priority,
      notes: fields.notes,
      updatedMs: issue.updated ?? 0,
      loggedMinutesToday,
    };
    if (group === 'done' && task.updatedMs < cutoffMs) continue;
    empty[group].push(task);
  }

  return empty;
}

// --- _vermilian-config and _vermilian-master-plan Knowledge Base Articles ---

const CONFIG_ARTICLE_SUMMARY = CONFIG_ARTICLE_TITLE;
const MASTER_PLAN_ARTICLE_SUMMARY = '_vermilian-master-plan';
const ARTICLE_FIELDS = 'id,idReadable,summary,content,updated';
// This YouTrack instance requires every Article to belong to a project.
// VERM (id 0-33) is a dedicated project created to own these articles — both
// _vermilian-config (application-managed JSON) and _vermilian-master-plan
// (human-maintained Markdown, ADR-0008) live here, as top-level siblings.
const VERMILIAN_ARTICLE_PROJECT_SHORT_NAME = 'VERM';

interface RawArticle {
  id: string;
  idReadable?: string; // e.g. VERM-A-12 (VERM-48)
  summary: string;
  content: string;
  updated: number;
}

export interface VermilianArticle {
  id: string;
  content: string;
  updated: number;
  /** The article's title, when the read returned it. */
  summary?: string;
}

export async function createVermilianArticle(
  url: string,
  token: string,
  content: string,
): Promise<VermilianArticle | null> {
  try {
    const result = await request<RawArticle>(
      url,
      token,
      `/api/articles?fields=${ARTICLE_FIELDS}`,
      {
        method: 'POST',
        body: JSON.stringify({
          summary: CONFIG_ARTICLE_SUMMARY,
          content,
          project: { shortName: VERMILIAN_ARTICLE_PROJECT_SHORT_NAME },
        }),
      },
    );
    return { id: result.id, content: result.content ?? content, updated: result.updated ?? 0 };
  } catch {
    return null;
  }
}

export async function updateVermilianArticle(
  url: string,
  token: string,
  articleId: string,
  content: string,
): Promise<{ updated: number } | null> {
  try {
    const result = await request<RawArticle>(
      url,
      token,
      `/api/articles/${articleId}?fields=${ARTICLE_FIELDS}`,
      { method: 'POST', body: JSON.stringify({ content }) },
    );
    return { updated: result.updated ?? 0 };
  } catch {
    return null;
  }
}

export async function deleteVermilianArticle(url: string, token: string, articleId: string): Promise<boolean> {
  try {
    await request<unknown>(url, token, `/api/articles/${articleId}`, { method: 'DELETE' });
    return true;
  } catch {
    return false;
  }
}

export async function getVermilianArticle(
  url: string,
  token: string,
  articleId: string,
): Promise<VermilianArticle | null> {
  try {
    const result = await request<RawArticle>(
      url,
      token,
      `/api/articles/${articleId}?fields=${ARTICLE_FIELDS}`,
    );
    return { id: result.id, summary: result.summary ?? '', content: result.content ?? '{}', updated: result.updated ?? 0 };
  } catch {
    return null;
  }
}

/**
 * One article by ID, telling absence (404) apart from a read that failed —
 * which getVermilianArticle collapses into null. Used where "gone" must be
 * confirmed, not assumed (the import's cleanup, VERM-104).
 */
export type ArticleLookupResult =
  | { state: 'found'; article: { id: string; summary: string; content: string; updated: number; projectShortName: string } }
  | { state: 'absent' }
  | { state: 'failed'; message: string };

export async function lookupVermilianArticle(url: string, token: string, articleId: string): Promise<ArticleLookupResult> {
  try {
    const r = await request<RawArticle & { project?: { shortName?: string } }>(
      url, token, `/api/articles/${encodeURIComponent(articleId)}?fields=${ARTICLE_FIELDS},project(shortName)`,
    );
    return {
      state: 'found',
      article: { id: r.id, summary: r.summary ?? '', content: r.content ?? '', updated: r.updated ?? 0, projectShortName: r.project?.shortName ?? '' },
    };
  } catch (err) {
    const e = err as { status?: unknown; message?: unknown } | null;
    if (e?.status === 404) return { state: 'absent' };
    return { state: 'failed', message: typeof e?.message === 'string' && e.message ? e.message : 'the article could not be read' };
  }
}

// --- _vermilian-jira-overlay Article (application-managed JSON) ---
// Holds the shared Jira connection profile (shared/jiraProfile.ts). Kept
// separate from _vermilian-config so older clients cannot drop it.

const JIRA_ARTICLE_SUMMARY = JIRA_PROFILE_ARTICLE_TITLE;

export async function findJiraArticle(
  url: string,
  token: string,
): Promise<VermilianArticle | null> {
  const articles = await request<RawArticle[]>(
    url,
    token,
    `/api/articles?fields=${ARTICLE_FIELDS}&$top=500`,
  );
  const match = articles.find((a) => a.summary === JIRA_ARTICLE_SUMMARY);
  return match ? { id: match.id, content: match.content ?? '{}', updated: match.updated ?? 0 } : null;
}

export async function createJiraArticle(
  url: string,
  token: string,
  content: string,
): Promise<VermilianArticle> {
  const result = await request<RawArticle>(
    url,
    token,
    `/api/articles?fields=${ARTICLE_FIELDS}`,
    {
      method: 'POST',
      body: JSON.stringify({
        summary: JIRA_ARTICLE_SUMMARY,
        content,
        project: { shortName: VERMILIAN_ARTICLE_PROJECT_SHORT_NAME },
      }),
    },
  );
  return { id: result.id, content: result.content ?? content, updated: result.updated ?? 0 };
}

// --- _vermilian-master-plan discovery (read-only — Vermilian never creates,
// updates, or overwrites this article; Kevin authors it by hand in YouTrack.
// See ADR-0008.) ---

const MASTER_PLAN_PAGE_SIZE = 100;
// Safety cap against runaway pagination (10,000 articles in one project),
// not a discovery-completeness bound: discovery only ever returns 'none' or
// 'ambiguous' once every page has actually been read, and returns
// 'discovery-incomplete' instead if this cap is hit first, rather than
// silently trusting a partial result the way a single `$top=500` request
// would (VERM-7 review correction, 2026-09-16).
const MASTER_PLAN_MAX_PAGES = 100;

type PagedArticlesResult =
  | { ok: true; articles: RawArticle[] }
  | { ok: false; reason: 'fetch-error' | 'incomplete' };

// Server-side project-scoped listing (confirmed against the live instance,
// 2026-09-16: `/api/admin/projects/<shortName>/articles` accepts the project
// shortName directly and returns only that project's articles) — paginated
// to exhaustion rather than trusting one bounded page, so completeness is
// established rather than assumed.
async function fetchAllProjectArticles(
  url: string,
  token: string,
  projectShortName: string,
): Promise<PagedArticlesResult> {
  const all: RawArticle[] = [];
  for (let page = 0; page < MASTER_PLAN_MAX_PAGES; page++) {
    let batch: RawArticle[];
    try {
      batch = await request<RawArticle[]>(
        url,
        token,
        `/api/admin/projects/${projectShortName}/articles?fields=${ARTICLE_FIELDS}` +
          `&$top=${MASTER_PLAN_PAGE_SIZE}&$skip=${page * MASTER_PLAN_PAGE_SIZE}`,
      );
    } catch {
      return { ok: false, reason: 'fetch-error' };
    }
    all.push(...batch);
    if (batch.length < MASTER_PLAN_PAGE_SIZE) return { ok: true, articles: all };
  }
  return { ok: false, reason: 'incomplete' };
}

export type MasterPlanDiscovery =
  | { status: 'none' }
  | { status: 'found'; article: VermilianArticle }
  // Every matching article's id, so a caller can tell whether the *same* set
  // of duplicates is still present versus a genuinely new one (VERM-7 review
  // correction: a dismissed diagnostic must reappear if the underlying
  // problem changes, not just if its kind is the same).
  | { status: 'ambiguous'; articles: VermilianArticle[] }
  // A request in the pagination chain failed outright — never collapsed
  // into 'none'. 'discovery-incomplete' is the distinct case where every
  // request succeeded but MASTER_PLAN_MAX_PAGES was exhausted before
  // pagination could prove completeness.
  | { status: 'discovery-error' }
  | { status: 'discovery-incomplete' };

export async function findMasterPlanArticle(
  url: string,
  token: string,
): Promise<MasterPlanDiscovery> {
  const result = await fetchAllProjectArticles(url, token, VERMILIAN_ARTICLE_PROJECT_SHORT_NAME);
  if (!result.ok) {
    return result.reason === 'fetch-error' ? { status: 'discovery-error' } : { status: 'discovery-incomplete' };
  }
  const matches = result.articles
    .filter((a) => a.summary === MASTER_PLAN_ARTICLE_SUMMARY)
    .map((a): VermilianArticle => ({ id: a.id, content: a.content ?? '', updated: a.updated ?? 0 }));
  if (matches.length === 0) return { status: 'none' };
  if (matches.length > 1) return { status: 'ambiguous', articles: matches };
  return { status: 'found', article: matches[0] };
}

// --- _vermilian-ws-<workspaceId> per-workspace configuration articles
// (VERM-43, ADR-0011 §4). Discovered by title prefix across every page of the
// VERM project's articles; a partial listing is reported, never trusted. Reads
// and content updates reuse getVermilianArticle / updateVermilianArticle. The
// logic that uses these lives in main/services/workspaceArticles.ts. ---

export type WorkspaceArticleListing =
  | { ok: true; articles: Array<{ id: string; idReadable?: string; summary: string; content: string; updated: number }> }
  | { ok: false; reason: 'fetch-error' | 'incomplete' };

export async function listWorkspaceArticles(url: string, token: string): Promise<WorkspaceArticleListing> {
  const result = await fetchAllProjectArticles(url, token, VERMILIAN_ARTICLE_PROJECT_SHORT_NAME);
  if (!result.ok) return result;
  return {
    ok: true,
    articles: result.articles
      .filter((a) => typeof a.summary === 'string' && a.summary.startsWith(WORKSPACE_ARTICLE_PREFIX))
      .map((a) => ({ id: a.id, summary: a.summary, content: a.content ?? '', updated: a.updated ?? 0 })),
  };
}

// The source articles migration reads (VERM-44): _vermilian-config and the
// Jira profile article, found by listing the VERM project to exhaustion, so a
// duplicate is seen rather than the first match picked.
export async function listMigrationSourceArticles(url: string, token: string): Promise<WorkspaceArticleListing> {
  const result = await fetchAllProjectArticles(url, token, VERMILIAN_ARTICLE_PROJECT_SHORT_NAME);
  if (!result.ok) return result;
  return {
    ok: true,
    articles: result.articles
      // The master-plan article too, so migration can give each YouTrack
      // workspace its stable ID (VERM-48).
      .filter((a) => a.summary === CONFIG_ARTICLE_SUMMARY || a.summary === JIRA_ARTICLE_SUMMARY || a.summary === MASTER_PLAN_ARTICLE_SUMMARY)
      .map((a) => ({ id: a.id, idReadable: a.idReadable, summary: a.summary, content: a.content ?? '', updated: a.updated ?? 0 })),
  };
}

export async function createWorkspaceArticle(
  url: string,
  token: string,
  workspaceId: string,
  content: string,
): Promise<(VermilianArticle & { summary: string }) | null> {
  try {
    const result = await request<RawArticle>(url, token, `/api/articles?fields=${ARTICLE_FIELDS}`, {
      method: 'POST',
      body: JSON.stringify({
        summary: workspaceArticleTitle(workspaceId),
        content,
        project: { shortName: VERMILIAN_ARTICLE_PROJECT_SHORT_NAME },
      }),
    });
    return {
      id: result.id,
      summary: result.summary ?? workspaceArticleTitle(workspaceId),
      content: result.content ?? content,
      updated: result.updated ?? 0,
    };
  } catch {
    return null;
  }
}

// --- A workspace's own master-plan article, by readable ID (VERM-48) ---
// Read through the workspace's own connection. A refusal keeps its HTTP
// status, so a missing article and an unreadable one are told apart.

export async function getArticleById(url: string, token: string, articleId: string): Promise<ArticleFetch> {
  try {
    const r = await request<RawArticle>(url, token, `/api/articles/${encodeURIComponent(articleId)}?fields=${ARTICLE_FIELDS}`);
    return { ok: true, article: { id: r.id, content: r.content ?? '', updated: r.updated ?? 0 } };
  } catch (e) {
    const status = (e as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? { ok: false, status } : { ok: false };
  }
}

// --- _vermilian-storage-activation marker (VERM-53) ---
// Found by listing the VERM project to exhaustion, so a duplicate is seen
// rather than the first match picked. Content updates reuse
// updateVermilianArticle; reads reuse getVermilianArticle.

export async function listStorageMarkerArticles(url: string, token: string): Promise<WorkspaceArticleListing> {
  const result = await fetchAllProjectArticles(url, token, VERMILIAN_ARTICLE_PROJECT_SHORT_NAME);
  if (!result.ok) return result;
  return {
    ok: true,
    articles: result.articles
      .filter((a) => a.summary === STORAGE_MARKER_TITLE)
      .map((a) => ({ id: a.id, summary: a.summary, content: a.content ?? '', updated: a.updated ?? 0 })),
  };
}

export async function createStorageMarkerArticle(
  url: string,
  token: string,
  content: string,
): Promise<(VermilianArticle & { summary: string }) | null> {
  try {
    const result = await request<RawArticle>(url, token, `/api/articles?fields=${ARTICLE_FIELDS}`, {
      method: 'POST',
      body: JSON.stringify({ summary: STORAGE_MARKER_TITLE, content, project: { shortName: VERMILIAN_ARTICLE_PROJECT_SHORT_NAME } }),
    });
    return { id: result.id, summary: STORAGE_MARKER_TITLE, content: result.content ?? content, updated: result.updated ?? 0 };
  } catch {
    return null;
  }
}
