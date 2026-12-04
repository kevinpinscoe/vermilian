// The Work in ConTower handoff contract (VERM-125, epic VERM-124; version 2,
// resume, VERM-130).
//
// Vermilian asks ConTower to work a ticket; ConTower decides how (focus a live
// lane, start in an eligible lane, or ask) and answers on the same connection.
// The transport is a local HTTP API that ConTower serves on an owner-only Unix
// domain socket (no TCP port). Spec: spec/features/work-in-contower.md.
//
// This module is the contract only: constants, types, canonical ticket
// identity and validators. Pure TypeScript — no Electron, no Node, no React —
// so main, renderer and tests can all import it, and ConTower can copy the
// fixtures in ./fixtures/contower/ without importing Vermilian.

export const HANDOFF_CONTRACT = 'vermilian-contower' as const;
/**
 * The version this Vermilian sends. Version 2 (resume) is understood by the
 * validators below; the client moves to it with the panels that show its
 * outcomes (VERM-131).
 */
export const HANDOFF_VERSION = 1 as const;
/** Every version the validators accept. Version 2 is a superset of version 1. */
export const HANDOFF_VERSIONS = [1, 2] as const;
export type HandoffVersion = (typeof HANDOFF_VERSIONS)[number];

/** Versioned endpoints on ConTower's socket. */
export const HANDOFF_ENDPOINTS = {
  health: { method: 'GET', path: '/v1/health' },
  work: { method: 'POST', path: '/v1/work' },
} as const;

/** Largest request or response body either side accepts, in bytes. */
export const HANDOFF_MAX_BODY_BYTES = 16 * 1024;

// ---------------------------------------------------------------- identity

export type HandoffTracker = 'youtrack' | 'jira';

/**
 * A ticket as both apps identify it. `tracker` + `instance` + `nativeId` is
 * the identity; `key` is for display only and never decides a match.
 *
 *   youtrack  instance = the server URL, normalised (normaliseYouTrackInstance)
 *             nativeId = the internal entity ID, e.g. `2-45`
 *   jira      instance = the Jira Cloud `cloudId`
 *             nativeId = the numeric issue ID, e.g. `10042`
 */
export interface TicketIdentity {
  tracker: HandoffTracker;
  instance: string;
  nativeId: string;
  key: string;
}

/** The ticket in a request: its identity plus display/navigation-only fields. */
export interface HandoffTicket extends TicketIdentity {
  /** Display only. Never used for matching. */
  summary?: string;
  /** Navigation only (browse URL, e.g. built from the Jira siteUrl). Never part of the identity. */
  url?: string;
}

const YOUTRACK_ENTITY_RE = /^[0-9]+-[0-9]+$/;
const JIRA_NATIVE_ID_RE = /^[1-9][0-9]{0,18}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}-[0-9]{1,12}$/;
// Atlassian cloudIds are UUIDs; accept any lower-case UUID-shaped value.
const CLOUD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_RE = CLOUD_ID_RE;

/**
 * Canonical form of a YouTrack server URL for identity: http(s) only, lower-
 * case scheme and host, default port dropped, path kept (YouTrack can live
 * under a path), no trailing slash, no query or fragment. Null when unusable.
 */
export function normaliseYouTrackInstance(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname) return null;
  if (u.username || u.password) return null;
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host.toLowerCase()}${path}`;
}

/**
 * The one string two identities share exactly when they are the same ticket.
 * The key, summary and url are deliberately not part of it.
 */
export function ticketIdentityKey(t: TicketIdentity): string {
  return `${t.tracker}|${t.instance}|${t.nativeId}`;
}

export function sameTicket(a: TicketIdentity, b: TicketIdentity): boolean {
  return ticketIdentityKey(a) === ticketIdentityKey(b);
}

// ---------------------------------------------------------------- request

/**
 * Kevin's answer to a question ConTower asked. `resume` (version 2 only) names
 * one of the sessions a choose-session result offered.
 */
export type HandoffChoice =
  | { kind: 'lane'; laneId: string }
  | { kind: 'start-fresh' }
  | { kind: 'resume'; sessionId: string };

export interface WorkRequest {
  contract: typeof HANDOFF_CONTRACT;
  version: HandoffVersion;
  /** One per click; a retry of the same click reuses it. UUID. */
  requestId: string;
  /** ISO 8601 UTC. */
  createdAt: string;
  ticket: HandoffTicket;
  /** Set on a follow-up that answers a choose-lane, ended-session-known, choose-session or session-unavailable result. */
  followsRequestId?: string;
  choice?: HandoffChoice;
  client: { app: 'vermilian'; version: string };
}

// ---------------------------------------------------------------- result

export interface HandoffLane {
  /** Opaque to Vermilian; only ever sent back in a choice. */
  laneId: string;
  /** What Kevin sees, e.g. the tmux window name. */
  laneName: string;
}

export interface LaneCandidate extends HandoffLane {
  state: string;
  ticketKey?: string;
}

/** How a live lane was matched: directly, or through the explicit Jira↔YouTrack mapping. */
export interface HandoffMatch {
  via: 'identity' | 'mapping';
  /** The ticket key the lane is working, when it differs from the requested key. */
  laneTicketKey?: string;
}

/** Reasons ConTower may refuse. Unknown codes from a newer ConTower are kept as strings. */
export const KNOWN_REFUSAL_CODES = [
  'invalid-request',
  'unsupported-version',
  'mapping-ambiguous',
  'mapping-lookup-failed',
  'lane-changed',
  'unknown-choice',
  'not-implemented',
  'session-unknown',
] as const;
export type RefusalCode = (typeof KNOWN_REFUSAL_CODES)[number] | (string & {});

/** A Claude Code session ConTower could resume (version 2). */
export interface SessionCandidate {
  /** Claude Code's session ID; sent back in a resume choice. */
  sessionId: string;
  /** When the session started. ISO 8601 UTC. */
  startedAt: string;
  /** The working directory it would be resumed from. */
  directory: string;
  /** The Git branch at its last activity. Absent when unknown or not in a repository. */
  branch?: string;
  /** Its last recorded activity. ISO 8601 UTC. */
  lastActivityAt: string;
  /** The host the session ran on. */
  host: string;
  /** What Kevin sees, e.g. the lane name it ran in. */
  label?: string;
}

/**
 * What ConTower's check found missing (CT-43). Unknown codes from a newer
 * ConTower are kept as strings; the message is always shown.
 */
export const KNOWN_MISSING_CODES = [
  'other-host',
  'still-active',
  'projects-unreadable',
  'transcript-missing',
  'transcript-ambiguous',
  'transcript-unreadable',
  'transcript-empty',
  'session-mismatch',
  'directory-unknown',
  'directory-mismatch',
  'directory-missing',
  'worktree-missing',
  'worktree-broken',
] as const;
export type MissingCode = (typeof KNOWN_MISSING_CODES)[number] | (string & {});

export interface MissingPiece {
  code: MissingCode;
  message: string;
}

interface ResultBase {
  contract: typeof HANDOFF_CONTRACT;
  version: HandoffVersion;
  requestId: string;
  /** ISO 8601 UTC. */
  completedAt: string;
  /** ConTower's host name, shown to Kevin. */
  host: string;
}

export type WorkResult =
  | (ResultBase & { outcome: 'focused'; lane: HandoffLane; match: HandoffMatch })
  | (ResultBase & { outcome: 'started'; lane: HandoffLane })
  | (ResultBase & { outcome: 'choose-lane'; candidates: LaneCandidate[] })
  | (ResultBase & { outcome: 'no-capacity'; eligibleLanes: number })
  | (ResultBase & { outcome: 'ended-session-known'; endedAt?: string; sessionLabel?: string })
  | (ResultBase & { outcome: 'refused'; reason: { code: RefusalCode; message: string } })
  // Version 2 only.
  | (ResultBase & { version: 2; outcome: 'resumed'; lane: HandoffLane; sessionId: string })
  | (ResultBase & { version: 2; outcome: 'choose-session'; candidates: SessionCandidate[] })
  | (ResultBase & { version: 2; outcome: 'session-unavailable'; sessionId?: string; sessionLabel?: string; missing: MissingPiece[] });

/** Outcomes a version 1 result may not carry. */
export const V2_OUTCOMES = ['resumed', 'choose-session', 'session-unavailable'] as const;

export type WorkOutcome = WorkResult['outcome'];

export interface HealthResponse {
  contract: typeof HANDOFF_CONTRACT;
  /** Contract versions this ConTower accepts. */
  versions: number[];
  app: 'contower';
  appVersion: string;
}

// ---------------------------------------------------------------- client-only outcomes

/** Why Vermilian could not get an answer. Never sent on the wire. */
export type UnavailableReason =
  | 'not-configured'
  | 'unsupported-platform'
  | 'socket-missing'
  | 'socket-not-owned'
  | 'connection-refused'
  | 'timeout'
  | 'incompatible-version'
  | 'bad-response';

/** Why Vermilian did not send at all. Never sent on the wire. */
export type NotSentReason = 'jira-cloud-id-missing' | 'ticket-identity-incomplete';

/** What the detail panel renders: ConTower's answer, or why there is none. */
export type HandoffOutcome =
  | WorkResult
  | { outcome: 'unavailable'; reason: UnavailableReason; message: string }
  | { outcome: 'not-sent'; reason: NotSentReason; message: string };

// ---------------------------------------------------------------- validation

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isIso = (v: unknown): v is string => isStr(v, 40) && !Number.isNaN(Date.parse(v as string));
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

const isVersion = (v: unknown): v is HandoffVersion => (HANDOFF_VERSIONS as readonly unknown[]).includes(v);
const isUuid = (v: unknown): v is string => isStr(v, 64) && UUID_RE.test(v);

function checkEnvelope(o: Obj): string | null {
  if (o.contract !== HANDOFF_CONTRACT) return 'contract must be "vermilian-contower"';
  if (!isVersion(o.version)) return `unsupported version: ${JSON.stringify(o.version)}`;
  if (!isStr(o.requestId, 64) || !UUID_RE.test(o.requestId)) return 'requestId must be a lower-case UUID';
  return null;
}

/** Validates a ticket identity, including the per-tracker instance and nativeId rules. */
export function checkTicketIdentity(t: unknown): string | null {
  if (!isObj(t)) return 'ticket must be an object';
  if (t.tracker !== 'youtrack' && t.tracker !== 'jira') return 'ticket.tracker must be youtrack or jira';
  if (!isStr(t.instance)) return 'ticket.instance is required';
  if (!isStr(t.nativeId, 32)) return 'ticket.nativeId is required';
  if (!isStr(t.key, 80) || !KEY_RE.test(t.key)) return 'ticket.key must look like PROJECT-123';
  if (t.tracker === 'youtrack') {
    if (normaliseYouTrackInstance(t.instance) !== t.instance) return 'ticket.instance must be a normalised YouTrack server URL';
    if (!YOUTRACK_ENTITY_RE.test(t.nativeId)) return 'ticket.nativeId must be a YouTrack entity ID such as 2-45';
  } else {
    if (!CLOUD_ID_RE.test(t.instance)) return 'ticket.instance must be the Jira cloudId';
    if (!JIRA_NATIVE_ID_RE.test(t.nativeId)) return 'ticket.nativeId must be the numeric Jira issue ID';
  }
  if (t.summary !== undefined && (typeof t.summary !== 'string' || t.summary.length > 1024)) return 'ticket.summary must be a string of at most 1024 characters';
  if (t.url !== undefined && (!isStr(t.url, 2048) || !/^https?:\/\//.test(t.url))) return 'ticket.url must be an http(s) URL';
  return null;
}

export function parseWorkRequest(raw: unknown): Parsed<WorkRequest> {
  if (!isObj(raw)) return fail('request must be a JSON object');
  const env = checkEnvelope(raw);
  if (env) return fail(env);
  if (!isIso(raw.createdAt)) return fail('createdAt must be an ISO 8601 time');
  const ticketError = checkTicketIdentity(raw.ticket);
  if (ticketError) return fail(ticketError);
  if (!isObj(raw.client) || raw.client.app !== 'vermilian' || !isStr(raw.client.version, 40)) return fail('client must be { app: "vermilian", version }');
  if (raw.choice !== undefined) {
    const c = raw.choice;
    if (!isObj(c)) return fail('choice must be an object');
    if (c.kind === 'lane') {
      if (!isStr(c.laneId)) return fail('choice.laneId is required');
    } else if (c.kind === 'resume') {
      if (raw.version !== 2) return fail('a resume choice needs version 2');
      if (!isUuid(c.sessionId)) return fail('choice.sessionId must be a lower-case UUID');
    } else if (c.kind !== 'start-fresh') {
      return fail(raw.version === 2 ? 'choice.kind must be lane, start-fresh or resume' : 'choice.kind must be lane or start-fresh');
    }
    if (!isStr(raw.followsRequestId, 64) || !UUID_RE.test(raw.followsRequestId)) return fail('a choice requires followsRequestId');
    if (raw.followsRequestId === raw.requestId) return fail('followsRequestId must differ from requestId');
  } else if (raw.followsRequestId !== undefined) {
    return fail('followsRequestId is only valid with a choice');
  }
  return { ok: true, value: raw as unknown as WorkRequest };
}

function checkLane(l: unknown, where: string): string | null {
  if (!isObj(l) || !isStr(l.laneId) || !isStr(l.laneName, 256)) return `${where} must have laneId and laneName`;
  return null;
}

function checkCandidate(c: unknown, where: string): string | null {
  if (!isObj(c)) return `${where} must be an object`;
  if (!isUuid(c.sessionId)) return `${where}.sessionId must be a lower-case UUID`;
  if (!isIso(c.startedAt)) return `${where}.startedAt must be an ISO 8601 time`;
  if (!isStr(c.directory, 4096)) return `${where}.directory is required`;
  if (c.branch !== undefined && !isStr(c.branch, 256)) return `${where}.branch must be a non-empty string`;
  if (!isIso(c.lastActivityAt)) return `${where}.lastActivityAt must be an ISO 8601 time`;
  if (!isStr(c.host, 255)) return `${where}.host is required`;
  if (c.label !== undefined && !isStr(c.label, 256)) return `${where}.label must be a non-empty string`;
  return null;
}

function checkMissing(m: unknown, where: string): string | null {
  if (!isObj(m) || !isStr(m.code, 64) || !isStr(m.message, 1024)) return `${where} must have code and message`;
  return null;
}

export function parseWorkResult(raw: unknown): Parsed<WorkResult> {
  if (!isObj(raw)) return fail('result must be a JSON object');
  const env = checkEnvelope(raw);
  if (env) return fail(env);
  if (!isIso(raw.completedAt)) return fail('completedAt must be an ISO 8601 time');
  if (!isStr(raw.host, 255)) return fail('host is required');
  if (raw.version === 1 && (V2_OUTCOMES as readonly unknown[]).includes(raw.outcome)) return fail(`${String(raw.outcome)} needs version 2`);
  if (raw.version === 2 && raw.outcome === 'ended-session-known') return fail('ended-session-known is version 1 only; version 2 answers with resumed, choose-session or session-unavailable');
  let e: string | null = null;
  switch (raw.outcome) {
    case 'focused': {
      e = checkLane(raw.lane, 'lane');
      const m = raw.match;
      if (!e && (!isObj(m) || (m.via !== 'identity' && m.via !== 'mapping'))) e = 'match.via must be identity or mapping';
      break;
    }
    case 'started':
      e = checkLane(raw.lane, 'lane');
      break;
    case 'choose-lane':
      if (!Array.isArray(raw.candidates) || raw.candidates.length < 2) e = 'choose-lane needs at least two candidates';
      else e = raw.candidates.map((c, i) => checkLane(c, `candidates[${i}]`) ?? (isObj(c) && isStr(c.state, 64) ? null : `candidates[${i}].state is required`)).find(Boolean) ?? null;
      break;
    case 'no-capacity':
      if (typeof raw.eligibleLanes !== 'number' || !Number.isInteger(raw.eligibleLanes) || raw.eligibleLanes < 0) e = 'eligibleLanes must be a non-negative integer';
      break;
    case 'ended-session-known':
      if (raw.endedAt !== undefined && !isIso(raw.endedAt)) e = 'endedAt must be an ISO 8601 time';
      break;
    case 'refused': {
      const r = raw.reason;
      if (!isObj(r) || !isStr(r.code, 64) || !isStr(r.message, 1024)) e = 'reason must have code and message';
      break;
    }
    case 'resumed':
      e = checkLane(raw.lane, 'lane') ?? (isUuid(raw.sessionId) ? null : 'sessionId must be a lower-case UUID');
      break;
    case 'choose-session':
      if (!Array.isArray(raw.candidates) || raw.candidates.length < 2) e = 'choose-session needs at least two candidates';
      else {
        e = raw.candidates.map((c, i) => checkCandidate(c, `candidates[${i}]`)).find(Boolean) ?? null;
        const ids = raw.candidates.map((c) => (c as Obj).sessionId);
        if (!e && new Set(ids).size !== ids.length) e = 'choose-session candidates must be different sessions';
      }
      break;
    case 'session-unavailable':
      if (raw.sessionId !== undefined && !isUuid(raw.sessionId)) e = 'sessionId must be a lower-case UUID';
      else if (raw.sessionLabel !== undefined && !isStr(raw.sessionLabel, 256)) e = 'sessionLabel must be a non-empty string';
      else if (!Array.isArray(raw.missing) || raw.missing.length < 1) e = 'session-unavailable must say what is missing';
      else e = raw.missing.map((m, i) => checkMissing(m, `missing[${i}]`)).find(Boolean) ?? null;
      break;
    default:
      e = `unknown outcome: ${JSON.stringify(raw.outcome)}`;
  }
  return e ? fail(e) : { ok: true, value: raw as unknown as WorkResult };
}

export function parseHealthResponse(raw: unknown): Parsed<HealthResponse> {
  if (!isObj(raw)) return fail('health must be a JSON object');
  if (raw.contract !== HANDOFF_CONTRACT) return fail('contract must be "vermilian-contower"');
  if (!Array.isArray(raw.versions) || !raw.versions.every((v) => Number.isInteger(v))) return fail('versions must be integers');
  if (raw.app !== 'contower' || !isStr(raw.appVersion, 40)) return fail('app must be contower with an appVersion');
  return { ok: true, value: raw as unknown as HealthResponse };
}

/** True when this Vermilian can talk to the ConTower that answered /v1/health. */
export function isCompatible(health: HealthResponse): boolean {
  return health.versions.includes(HANDOFF_VERSION);
}

/**
 * The highest version both sides accept, for a client that can send either:
 * 2 when ConTower lists it, else 1, else null (incompatible). A ConTower that
 * lists only version 1 never receives a resume choice.
 */
export function negotiateVersion(health: HealthResponse): HandoffVersion | null {
  const shared = HANDOFF_VERSIONS.filter((v) => health.versions.includes(v));
  return shared.length ? shared[shared.length - 1] : null;
}
