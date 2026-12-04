// Work in ConTower client (VERM-126, epic VERM-124; contract VERM-125).
//
// Calls ConTower's local HTTP API over its owner-only Unix domain socket:
// GET /v1/health, then POST /v1/work. Every failure becomes the contract's
// client-side `unavailable` or `not-sent` outcome with a reason — this module
// never throws to its caller.
//
// The rules, in the order they are checked:
//   1. The integration is enabled in this host's settings (off by default).
//   2. The platform can run ConTower (not Windows).
//   3. The work request is well formed (workspace, issue, request id, choice).
//   4. The workspace is resolved here from its configuration; its tracker and
//      instance (normalised YouTrack server URL, or Jira cloudId) come from it,
//      never from the renderer. A Jira workspace with no cloudId first tries
//      the non-interactive detection (VERM-127); if that fails it is `not-sent`.
//   5. The socket path is a socket owned by this user, with no group or other
//      permissions on it or on its directory.
//   6. /v1/health lists a contract version this Vermilian speaks. It sends
//      version 2 (resume) when ConTower lists it, else version 1 (VERM-131).
//      A resume choice cannot be sent in version 1.
//   7. /v1/work's answer validates and echoes the request id.
//
// No child process and no TCP: Node's http client with `socketPath` only. The
// side effects (filesystem, HTTP, platform, clock) are injected so the rules
// run under vitest against a real socket.

import http from 'node:http';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { ContowerConfig } from '../../shared/config';
import {
  HANDOFF_CONTRACT,
  HANDOFF_ENDPOINTS,
  HANDOFF_MAX_BODY_BYTES,
  HANDOFF_VERSION,
  negotiateVersion,
  normaliseYouTrackInstance,
  parseHealthResponse,
  parseWorkRequest,
  parseWorkResult,
  type HandoffOutcome,
  type HandoffTicket,
  type HandoffVersion,
  type UnavailableReason,
  type WorkRequest,
} from '../../shared/contowerHandoff';
import type { ContowerHealthResult, ContowerWorkArgs } from '../../shared/ipc';

export const HEALTH_TIMEOUT_MS = 2_000;
export const WORK_TIMEOUT_MS = 30_000;

/** The workspace's tracker as its configuration names it; null when unknown. */
export type ContowerWorkspaceTarget =
  | { kind: 'youtrack'; serverUrl: string }
  | { kind: 'jira'; cloudId: string; siteUrl?: string }
  | null;

export interface SocketStat {
  isSocket: boolean;
  isDirectory: boolean;
  uid: number;
  mode: number;
}

export interface HttpReply {
  status: number;
  body: string;
}

export interface ContowerClientDeps {
  config: () => Promise<ContowerConfig>;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  /** null where the platform has no uid (Windows). */
  uid: number | null;
  appVersion: string;
  resolveWorkspace: (workspaceId: string) => Promise<ContowerWorkspaceTarget>;
  /**
   * Detects a Jira workspace's missing cloudId without any interaction and
   * saves it on that workspace (VERM-127). Null when it cannot be detected.
   */
  detectJiraCloudId?: (workspaceId: string, siteUrl: string) => Promise<string | null>;
  lstat?: (p: string) => Promise<SocketStat>;
  request?: (socketPath: string, method: string, urlPath: string, body: string | null, timeoutMs: number) => Promise<HttpReply>;
  now?: () => Date;
  healthTimeoutMs?: number;
  workTimeoutMs?: number;
  /** Called on every entry (e2e counter, VERM-106 boundary test). */
  onCall?: () => void;
}

/** The default socket path for a platform, matching ConTower's (CT-35). */
export function defaultContowerSocketPath(platform: NodeJS.Platform, env: Record<string, string | undefined>, homedir: string): string {
  if (platform === 'darwin') return path.posix.join(homedir, 'Library', 'Application Support', 'ConTower', 'api.sock');
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime && path.posix.isAbsolute(runtime)) return path.posix.join(runtime, 'contower', 'api.sock');
  return path.posix.join(homedir, '.local', 'state', 'contower', 'api.sock');
}

const MESSAGES: Record<UnavailableReason, string> = {
  'not-configured': 'ConTower is not set up on this computer. Turn it on in Settings → ConTower.',
  'unsupported-platform': 'ConTower does not run on this platform.',
  'socket-missing': 'ConTower is not running, or its socket path in Settings is wrong.',
  'socket-not-owned': 'The ConTower socket is not owned by you, or others can open it, so Vermilian will not use it.',
  'connection-refused': 'ConTower is not accepting connections. Start ConTower and try again.',
  timeout: 'ConTower did not answer in time.',
  'incompatible-version': 'This ConTower does not speak the same handoff version as Vermilian. Update one of them.',
  'bad-response': 'ConTower sent an answer Vermilian could not read.',
};

const unavailable = (reason: UnavailableReason, detail?: string): Extract<HandoffOutcome, { outcome: 'unavailable' }> => ({
  outcome: 'unavailable',
  reason,
  message: detail ? `${MESSAGES[reason]} (${detail})` : MESSAGES[reason],
});

type NotSent = Extract<HandoffOutcome, { outcome: 'not-sent' }>;

/** The step Kevin takes when the cloudId could not be detected (not-sent). */
export function jiraCloudIdMissing(siteUrl?: string): NotSent {
  const site = siteUrl ? ` from ${siteUrl}` : '';
  return {
    outcome: 'not-sent',
    reason: 'jira-cloud-id-missing',
    message:
      `Vermilian could not detect this Jira workspace's cloud ID${site}, so nothing was sent to ConTower. ` +
      'Check that the workspace\'s site URL is your Atlassian site and that the site is reachable, then try again.',
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function defaultLstat(p: string): Promise<SocketStat> {
  const s = await fsp.lstat(p);
  return { isSocket: s.isSocket(), isDirectory: s.isDirectory(), uid: s.uid, mode: s.mode };
}

function defaultRequest(socketPath: string, method: string, urlPath: string, body: string | null, timeoutMs: number): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path: urlPath,
        headers: body === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > HANDOFF_MAX_BODY_BYTES) {
            reject(Object.assign(new Error('response too large'), { code: 'ETOOLARGE' }));
            res.removeAllListeners('data');
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function errorReason(e: unknown): UnavailableReason {
  const code = (e as { code?: string } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'socket-missing';
  if (code === 'ECONNREFUSED' || code === 'ENOTSOCK') return 'connection-refused';
  if (code === 'ETIMEDOUT') return 'timeout';
  return 'bad-response';
}

/**
 * The request in the version ConTower and Vermilian share; null when it cannot
 * be expressed in that version (a resume choice to a version 1 ConTower).
 */
export function withVersion(req: WorkRequest, version: HandoffVersion): WorkRequest | null {
  const next = { ...req, version };
  const parsed = parseWorkRequest(next);
  return parsed.ok ? parsed.value : null;
}

export function createContowerClient(deps: ContowerClientDeps) {
  const lstat = deps.lstat ?? defaultLstat;
  const request = deps.request ?? defaultRequest;
  const now = deps.now ?? (() => new Date());
  const healthTimeout = deps.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const workTimeout = deps.workTimeoutMs ?? WORK_TIMEOUT_MS;

  async function socketPathFor(cfg: ContowerConfig): Promise<string> {
    return cfg.socketPath || defaultContowerSocketPath(deps.platform, deps.env, deps.homedir);
  }

  // Rule 5: a socket, ours, and private — and so is its directory.
  async function checkSocket(socketPath: string): Promise<UnavailableReason | null> {
    if (!path.posix.isAbsolute(socketPath)) return 'socket-missing';
    let sock: SocketStat;
    let dir: SocketStat;
    try {
      sock = await lstat(socketPath);
      dir = await lstat(path.posix.dirname(socketPath));
    } catch (e) {
      return errorReason(e) === 'socket-missing' ? 'socket-missing' : 'bad-response';
    }
    if (!sock.isSocket) return 'socket-missing';
    if (deps.uid === null || sock.uid !== deps.uid || dir.uid !== deps.uid) return 'socket-not-owned';
    if ((sock.mode & 0o077) !== 0 || (dir.mode & 0o077) !== 0 || !dir.isDirectory) return 'socket-not-owned';
    return null;
  }

  // Rules 1, 2, 5, 6.
  async function connect(override?: { socketPath: string }): Promise<{ ok: true; socketPath: string; appVersion: string; version: HandoffVersion } | { ok: false; reason: UnavailableReason; detail?: string; socketPath: string }> {
    // A Settings test names the path being edited; it runs whether or not the
    // integration is switched on yet.
    const cfg = override ? { enabled: true, socketPath: override.socketPath.trim() } : await deps.config();
    const socketPath = await socketPathFor(cfg);
    if (!cfg.enabled) return { ok: false, reason: 'not-configured', socketPath };
    if (deps.platform === 'win32') return { ok: false, reason: 'unsupported-platform', socketPath };
    const bad = await checkSocket(socketPath);
    if (bad) return { ok: false, reason: bad, socketPath };
    let reply: HttpReply;
    try {
      reply = await request(socketPath, HANDOFF_ENDPOINTS.health.method, HANDOFF_ENDPOINTS.health.path, null, healthTimeout);
    } catch (e) {
      return { ok: false, reason: errorReason(e), socketPath };
    }
    if (reply.status !== 200) return { ok: false, reason: 'bad-response', detail: `health HTTP ${reply.status}`, socketPath };
    let json: unknown;
    try {
      json = JSON.parse(reply.body);
    } catch {
      return { ok: false, reason: 'bad-response', detail: 'health was not JSON', socketPath };
    }
    const health = parseHealthResponse(json);
    if (!health.ok) return { ok: false, reason: 'bad-response', detail: health.error, socketPath };
    const version = negotiateVersion(health.value);
    if (version === null) return { ok: false, reason: 'incompatible-version', detail: `ConTower ${health.value.appVersion} accepts versions ${health.value.versions.join(', ')}`, socketPath };
    return { ok: true, socketPath, appVersion: health.value.appVersion, version };
  }

  async function health(override?: { socketPath: string }): Promise<ContowerHealthResult> {
    deps.onCall?.();
    const c = await connect(override && typeof override.socketPath === 'string' ? override : undefined);
    if (c.ok) return { ok: true, appVersion: c.appVersion, socketPath: c.socketPath };
    const u = unavailable(c.reason, c.detail);
    return { ok: false, reason: c.reason, message: u.message, socketPath: c.socketPath };
  }

  // Rules 3 and 4: build the request; null ticket means not-sent. It is built
  // and checked at the highest version; work() applies the negotiated one.
  async function buildRequest(args: ContowerWorkArgs): Promise<WorkRequest | NotSent> {
    const incomplete = (message: string): NotSent => ({ outcome: 'not-sent', reason: 'ticket-identity-incomplete', message });
    if (typeof args !== 'object' || args === null) return incomplete('No ticket was given.');
    if (typeof args.workspaceId !== 'string' || !args.workspaceId) return incomplete('No workspace was given.');
    if (typeof args.requestId !== 'string' || !UUID_RE.test(args.requestId)) return incomplete('The request has no valid request ID.');
    const issue = args.issue;
    if (typeof issue !== 'object' || issue === null || typeof issue.nativeId !== 'string' || typeof issue.key !== 'string') {
      return incomplete('The ticket has no native ID or key.');
    }
    const target = await deps.resolveWorkspace(args.workspaceId);
    if (!target) return incomplete('The workspace was not found in the configuration.');
    let ticket: HandoffTicket;
    if (target.kind === 'youtrack') {
      const instance = normaliseYouTrackInstance(target.serverUrl);
      if (!instance) return incomplete('The workspace has no usable YouTrack server URL.');
      ticket = { tracker: 'youtrack', instance, nativeId: issue.nativeId, key: issue.key };
    } else {
      let cloudId = target.cloudId;
      if (!cloudId && target.siteUrl && deps.detectJiraCloudId) {
        cloudId = (await deps.detectJiraCloudId(args.workspaceId, target.siteUrl)) ?? '';
      }
      if (!cloudId) return jiraCloudIdMissing(target.siteUrl);
      ticket = { tracker: 'jira', instance: cloudId, nativeId: issue.nativeId, key: issue.key };
    }
    if (typeof issue.summary === 'string' && issue.summary) ticket.summary = issue.summary.slice(0, 1024);
    if (typeof issue.url === 'string' && /^https?:\/\//.test(issue.url)) ticket.url = issue.url;
    const req: WorkRequest = {
      contract: HANDOFF_CONTRACT,
      version: HANDOFF_VERSION,
      requestId: args.requestId,
      createdAt: now().toISOString(),
      ticket,
      client: { app: 'vermilian', version: deps.appVersion },
      ...(args.choice ? { choice: args.choice, followsRequestId: args.followsRequestId } : {}),
    };
    const parsed = parseWorkRequest(req);
    return parsed.ok ? parsed.value : incomplete(parsed.error);
  }

  async function work(args: ContowerWorkArgs): Promise<HandoffOutcome> {
    deps.onCall?.();
    try {
      const built = await buildRequest(args);
      if ('outcome' in built) return built;
      const c = await connect();
      if (!c.ok) return unavailable(c.reason, c.detail);
      const sent = withVersion(built, c.version);
      if (!sent) return unavailable('incompatible-version', 'resuming a session needs ConTower to accept version 2');
      let reply: HttpReply;
      try {
        reply = await request(c.socketPath, HANDOFF_ENDPOINTS.work.method, HANDOFF_ENDPOINTS.work.path, JSON.stringify(sent), workTimeout);
      } catch (e) {
        return unavailable(errorReason(e));
      }
      if (reply.status !== 200) return unavailable('bad-response', `work HTTP ${reply.status}`);
      let json: unknown;
      try {
        json = JSON.parse(reply.body);
      } catch {
        return unavailable('bad-response', 'work answer was not JSON');
      }
      const result = parseWorkResult(json);
      if (!result.ok) return unavailable('bad-response', result.error);
      if (result.value.requestId !== sent.requestId) return unavailable('bad-response', 'the answer is for a different request');
      if (result.value.version !== sent.version) return unavailable('bad-response', `asked in version ${sent.version}, answered in version ${result.value.version}`);
      return result.value;
    } catch (e) {
      return unavailable('bad-response', e instanceof Error ? e.message : String(e));
    }
  }

  return { health, work };
}
