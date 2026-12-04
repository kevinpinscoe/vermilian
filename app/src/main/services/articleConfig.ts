// Singleton service that owns the _vermilian-config Article.
// Reads on first use; writes are debounced 1.5s.  Falls back to local
// workspace-config.json if the Article is unavailable.

import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArticleFullConfig, BoardConfig, Dismissals, NotThisWeekDismissal } from '../../shared/boardConfig';
import {
  emptyArticleConfig,
  defaultBoardConfig,
  dismissalKey,
} from '../../shared/boardConfig';
import {
  parseArticleConfig,
  serialiseArticleConfig,
  mergeRemoteConfig,
} from '../../shared/articleCodec';
import type { VermilianConfig } from '../../shared/workspace';
import type { ConfigSyncStatus } from '../../shared/ipc';
import { CONFIG_ARTICLE_TITLE } from '../../shared/workspaceMigration';
import { configFormat, normaliseServerUrl, parseConfigArticleIdentity, type ConfigArticleIdentity } from '../../shared/configArticle';
import { youtrack as yt } from '../api/client';
import { writeFileAtomic } from './atomicFile';

// Vermilian creates its articles in this project only (api/youtrack.ts).
const ARTICLE_PROJECT = 'VERM';

// ─── Status notifier (set by ipc.ts to broadcast to renderer windows) ─────────

type StatusNotifier = (status: ConfigSyncStatus) => void;
let notify: StatusNotifier = () => { /* no-op until wired */ };

export function setStatusNotifier(fn: StatusNotifier): void {
  notify = fn;
}

// ─── Storage guard (VERM-53) ─────────────────────────────────────────────────
// Every remote write of _vermilian-config asks first. The guard refuses when
// this machine uses per-workspace storage, when per-workspace storage is
// active elsewhere, or when the activation marker cannot be verified. A
// refused write is not sent and not retried; the edit stays in the local
// cache only, and the renderer is told why.

export type LegacyWriteGuard = () => Promise<{ allowed: boolean; message: string }>;
let writeGuard: LegacyWriteGuard = async () => ({ allowed: false, message: 'Configuration storage has not been checked yet.' });

export function setWriteGuard(fn: LegacyWriteGuard): void {
  writeGuard = fn;
}

// ─── Which article it is (VERM-167) ──────────────────────────────────────────
// An article is _vermilian-config only when its server, id, project, title and
// format all say so. The identity is remembered per server, as a starting point
// only: the article itself is read and checked again before every write.

function identityFile(): string {
  return path.join(app.getPath('userData'), 'article-config-identity.json');
}

// Before VERM-167: an id alone, for whichever server was configured then. It
// never selects an article any more; see discover().
function legacyIdFile(): string {
  return path.join(app.getPath('userData'), 'article-config-id.txt');
}

async function rememberedIdentity(serverUrl: string): Promise<ConfigArticleIdentity | null> {
  const raw = await fs.readFile(identityFile(), 'utf8').catch(() => '');
  const identity = parseConfigArticleIdentity(raw);
  return identity?.serverUrl === serverUrl ? identity : null;
}

// Best effort: without it the article is searched for again next time.
async function rememberIdentity(serverUrl: string, articleId: string): Promise<void> {
  const identity: ConfigArticleIdentity = { schema: 1, serverUrl, articleId, project: ARTICLE_PROJECT, title: CONFIG_ARTICLE_TITLE };
  try {
    const text = JSON.stringify(identity, null, 2);
    if ((await fs.readFile(identityFile(), 'utf8').catch(() => '')) !== text) await writeFileAtomic(identityFile(), text);
    await fs.rm(legacyIdFile(), { force: true });
  } catch (e) {
    console.warn(`[vermilian] the configuration article's identity was not stored (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

type Resolved =
  | { kind: 'article'; article: { id: string; content: string; updated: number } }
  | { kind: 'none' } // certainly none on this server: it may be created
  | { kind: 'unavailable'; message: string } // could not be checked; try again later
  | { kind: 'refused'; message: string } // needs the user
  | { kind: 'too-new'; version: number };

const NOTHING_WRITTEN = 'Nothing was written to YouTrack.';

/** Reads and checks the configuration article. Never guesses between two. */
async function resolveArticle(url: string, token: string, serverUrl: string): Promise<Resolved> {
  const known = articleId ?? (await rememberedIdentity(serverUrl))?.articleId ?? null;
  if (known) {
    const r = await yt.lookupVermilianArticle(url, token, known);
    if (r.state === 'failed') return { kind: 'unavailable', message: r.message };
    if (r.state === 'found' && r.article.summary === CONFIG_ARTICLE_TITLE && r.article.projectShortName === ARTICLE_PROJECT) {
      return checkedFormat(r.article);
    }
    // Deleted, renamed, moved, or never it: look for the real one.
  }
  const found = await discover(url, token);
  if (found.kind === 'none' && known) {
    return {
      kind: 'refused',
      message: `The configuration article ${CONFIG_ARTICLE_TITLE} used before can no longer be found in project ${ARTICLE_PROJECT}. ${NOTHING_WRITTEN} `
        + 'Check your access and whether it was renamed, moved or deleted. Force resync in Settings creates a new one if it is really gone.',
    };
  }
  return found;
}

function checkedFormat(article: { id: string; content: string; updated: number }): Resolved {
  const format = configFormat(article.content);
  if (format === 'ok') return { kind: 'article', article };
  if (format !== 'not-config') return { kind: 'too-new', version: format.tooNew };
  return {
    kind: 'refused',
    message: `The content of the YouTrack article ${CONFIG_ARTICLE_TITLE} is not a Vermilian configuration. ${NOTHING_WRITTEN} Restore it from the article's history.`,
  };
}

async function discover(url: string, token: string): Promise<Resolved> {
  const listed = await yt.listMigrationSourceArticles(url, token);
  if (!listed.ok) return { kind: 'unavailable', message: 'the articles could not be listed' };
  const matches = listed.articles.filter((a) => a.summary === CONFIG_ARTICLE_TITLE);
  if (matches.length > 1) {
    return {
      kind: 'refused',
      message: `${matches.length} articles in project ${ARTICLE_PROJECT} are named ${CONFIG_ARTICLE_TITLE} (${matches.map((a) => a.idReadable ?? a.id).join(', ')}). `
        + `${NOTHING_WRITTEN} Rename or delete all but the right one.`,
    };
  }
  if (matches.length === 1) return checkedFormat(matches[0]);
  // None. An id remembered before VERM-167 is asked one thing only: whether it
  // is the configuration article, outside its project, so as not to make a second.
  const old = (await fs.readFile(legacyIdFile(), 'utf8').catch(() => '')).trim();
  if (old) {
    const r = await yt.lookupVermilianArticle(url, token, old);
    if (r.state === 'failed') return { kind: 'unavailable', message: r.message };
    if (r.state === 'found' && r.article.summary === CONFIG_ARTICLE_TITLE) {
      return { kind: 'refused', message: `The article ${CONFIG_ARTICLE_TITLE} is not in project ${ARTICLE_PROJECT}. ${NOTHING_WRITTEN} Move it back to that project.` };
    }
  }
  return { kind: 'none' };
}

// ─── Module-level state (singleton in main process) ──────────────────────────

let cache: ArticleFullConfig | null = null;
let articleId: string | null = null;
let lastReadUpdated = 0;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let loading: { server: string; promise: Promise<void> } | null = null;
// The server everything above was read from. Nothing of one server's is ever
// sent to another (VERM-167). `serverEpoch` lets work that awaited notice.
let server: string | null = null;
let serverEpoch = 0;

/**
 * The configured server. When it changed, what was read from the old one is
 * dropped, unsaved edits included: they are that server's, never this one's.
 */
export function bindServer(url: string): void {
  const next = normaliseServerUrl(url);
  if (!next || next === server) return;
  const changed = server !== null;
  server = next;
  if (!changed) return;
  if (hasUnsavedEdits()) {
    notify({ kind: 'article-unverified', message: 'A configuration change made on the previous YouTrack server had not been saved there. It was not sent to the new server.' });
  }
  dropServerState();
}

function dropServerState(): void {
  serverEpoch++;
  cache = null;
  articleId = null;
  lastReadUpdated = 0;
  savedRevision = revision;
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  retryDelay = 0;
  writeHadFailure = false;
}

function report(r: Resolved): void {
  if (r.kind === 'refused') notify({ kind: 'article-unverified', message: r.message });
  if (r.kind === 'too-new') notify({ kind: 'version-too-high', version: r.version });
}

// Write-failure backoff state. A failed remote write retries with exponential
// backoff (2s → 30s cap) until it succeeds; the renderer is told once on the
// first failure and once on recovery so it can show / clear a single toast.
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 0;
let writeHadFailure = false;

// Unsaved-edit tracking (VERM-53 review). Every local edit bumps `revision`;
// `savedRevision` is the newest revision a write has *verified* in YouTrack
// (written, then read back identical). The cache has unsaved edits exactly
// when the two differ — whether a save is debounced, retrying, in flight or
// was refused.
let revision = 0;
let savedRevision = 0;
const hasUnsavedEdits = () => revision !== savedRevision;

/** Whether an edit has not yet been verified in YouTrack (VERM-123: asked about on quit). */
export function hasUnsavedChanges(): boolean {
  return hasUnsavedEdits();
}

// Writes run one at a time, in order: an overlapping save waits for the one
// in flight instead of interleaving with it.
let writeChain: Promise<unknown> = Promise.resolve();

// While activation of per-workspace storage runs, edits to the shared article
// are refused and no save or retry is started, so nothing can change
// _vermilian-config after the final verified flush (VERM-53 review).
let frozen = false;
export const ACTIVATION_IN_PROGRESS_MESSAGE =
  'Per-workspace storage is being activated; configuration changes are paused until it finishes.';

export function isFrozenForActivation(): boolean {
  return frozen;
}

// Parse / serialise / merge live in shared/articleCodec.ts so they can be
// unit-tested without Electron.

// ─── Load ─────────────────────────────────────────────────────────────────────

export async function load(url: string, token: string): Promise<void> {
  const target = normaliseServerUrl(url);
  if (!target || !token) return;
  bindServer(url);
  if (loading?.server !== target) {
    const promise = _load(url, token, target).finally(() => {
      if (loading?.promise === promise) loading = null;
    });
    loading = { server: target, promise };
  }
  await loading.promise;
}

async function _load(url: string, token: string, target: string): Promise<void> {
  const epoch = serverEpoch;
  let found = await resolveArticle(url, token, target);
  if (epoch !== serverEpoch) return; // the server changed meanwhile

  if (found.kind === 'none') {
    // First run — create the Article (never once per-workspace storage is in play).
    if (!(await writeGuard()).allowed || epoch !== serverEpoch) return;
    const created = await yt.createVermilianArticle(url, token, serialiseArticleConfig(emptyArticleConfig()));
    if (!created || epoch !== serverEpoch) return;
    found = { kind: 'article', article: created };
  }
  // With per-workspace storage this article is not used, so its state is not news.
  if (found.kind !== 'refused' || (await writeGuard()).allowed) report(found);
  if (epoch !== serverEpoch) return;
  if (found.kind === 'too-new') {
    // Refuse to cache a config newer than this client understands.
    cache = null;
    throw new Error(`CONFIG_VERSION_TOO_HIGH:${found.version}`);
  }
  if (found.kind !== 'article') return; // unavailable or refused — run with local cache only

  articleId = found.article.id;
  lastReadUpdated = found.article.updated;
  await rememberIdentity(target, articleId);
  if (epoch !== serverEpoch) return;

  // An edit made while this was loading is not in the article: keep it.
  const read = parseArticleConfig(found.article.content);
  if (cache && hasUnsavedEdits()) {
    cache = mergeRemoteConfig(read, cache);
    return;
  }
  cache = read;
  savedRevision = revision; // what was just read is what YouTrack holds
}

// ─── Get helpers ─────────────────────────────────────────────────────────────

export function getCachedConfig(): ArticleFullConfig | null {
  return cache;
}

export function getBoardConfig(projectId: string): BoardConfig {
  return cache?.boards[projectId] ?? defaultBoardConfig(projectId);
}

export function getWorkspaceConfig(): VermilianConfig | null {
  if (!cache || !cache.workspaces.length) return null;
  return {
    version: 1,
    workspaces: cache.workspaces,
    activeWorkspaceId: cache.activeWorkspaceId,
  };
}

export function getDismissals(): Dismissals {
  return cache?.dismissals ?? {};
}

// ─── Wait / force-reload ─────────────────────────────────────────────────────

// Blocks until the Article has loaded (or a bounded timeout elapses) instead
// of letting a caller read a not-yet-hydrated `cache` and fall back to a
// possibly-stale local file. Serving that stale fallback to the renderer is
// what let one machine's pre-rebuild project ids get echoed back through a
// later save and clobber the shared Article — see RUNBOOK.md.
export async function waitForLoad(url: string, token: string, timeoutMs = 5000): Promise<void> {
  bindServer(url);
  if (cache) return;
  await Promise.race([
    load(url, token),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// Discards the in-memory cache and article-id and re-fetches from scratch.
// Used by the "Force resync from server" Settings action to recover from a
// corrupted Article without requiring manual API surgery.
export async function forceReload(url: string, token: string): Promise<VermilianConfig | null> {
  bindServer(url);
  dropServerState(); // local edits are discarded on purpose
  loading = null;
  // The user asked to start over, so the article may be found, or made, anew.
  await fs.rm(identityFile(), { force: true });
  await load(url, token);
  return getWorkspaceConfig();
}

// ─── Update helpers ──────────────────────────────────────────────────────────

// Each edit returns false, changing nothing, while activation is in progress.

export function updateBoardConfig(config: BoardConfig): boolean {
  if (frozen) return false;
  if (!cache) cache = emptyArticleConfig();
  cache = { ...cache, boards: { ...cache.boards, [config.boardId]: config } };
  revision++;
  return true;
}

export function removeBoardConfig(projectId: string): boolean {
  if (frozen) return false;
  if (!cache) return true;
  const boards = { ...cache.boards };
  delete boards[projectId];
  cache = { ...cache, boards };
  revision++;
  return true;
}

// The active workspace is per-machine (VERM-46, ADR-0011 §2) and lives in
// userData/active-workspace.json. The article's activeWorkspaceId is kept as
// it is — never taken from the caller — so switching on one machine cannot
// move another, and older clients still find the value they expect.
export function updateWorkspaceConfig(wsConfig: VermilianConfig): boolean {
  if (frozen) return false;
  if (!cache) cache = emptyArticleConfig();
  cache = {
    ...cache,
    workspaces: wsConfig.workspaces,
  };
  revision++;
  return true;
}

export function setDismissal(entry: NotThisWeekDismissal): boolean {
  if (frozen) return false;
  if (!cache) cache = emptyArticleConfig();
  const key = dismissalKey(entry.workspace, entry.issueId);
  cache = { ...cache, dismissals: { ...cache.dismissals, [key]: entry } };
  revision++;
  return true;
}

// ─── Debounced write ─────────────────────────────────────────────────────────

export function scheduleSave(url: string, token: string): void {
  if (frozen) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void _write(url, token);
  }, 1500);
}

export type WriteOutcome =
  | { kind: 'written' } // sent and read back identical
  | { kind: 'clean' } // no unsaved edits: nothing sent
  | { kind: 'blocked'; message: string } // the storage guard refused it
  | { kind: 'failed'; message: string }; // not accepted, or not verified

// Queue a write behind any write already running.
function _write(url: string, token: string): Promise<WriteOutcome> {
  const next = writeChain.then(() => doWrite(url, token));
  writeChain = next.catch(() => undefined);
  return next;
}

// Same document, ignoring formatting: YouTrack may store whitespace differently.
function sameContent(a: string, b: string): boolean {
  if (a === b) return true;
  const strip = (x: string) => x.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    return JSON.stringify(JSON.parse(strip(a))) === JSON.stringify(JSON.parse(strip(b)));
  } catch {
    return false;
  }
}

async function doWrite(url: string, token: string): Promise<WriteOutcome> {
  if (!hasUnsavedEdits()) return { kind: 'clean' };
  if (!cache || !url || !token) return { kind: 'failed', message: 'YouTrack is not configured, so the configuration could not be saved.' };

  const target = normaliseServerUrl(url);
  if (server === null) bindServer(url);
  if (!target || target !== server) {
    // The edits belong to another server; bindServer() decides about them.
    return { kind: 'failed', message: 'The YouTrack server changed, so the configuration was not saved to it.' };
  }
  const epoch = serverEpoch;
  const moved: WriteOutcome = { kind: 'failed', message: 'The YouTrack server changed during the save.' };

  const guard = await writeGuard();
  if (epoch !== serverEpoch) return moved;
  if (!guard.allowed) {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryDelay = 0;
    notify({ kind: 'storage-blocked', message: guard.message });
    return { kind: 'blocked', message: guard.message };
  }

  // Which article this is, checked against YouTrack now (VERM-167).
  const found = await resolveArticle(url, token, target);
  if (epoch !== serverEpoch) return moved;
  if (found.kind === 'refused' || found.kind === 'too-new') {
    // Not retried by itself: the user has to act. The edit stays, and the next
    // save, or quitting, tries again.
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryDelay = 0;
    report(found);
    return { kind: 'blocked', message: found.kind === 'refused' ? found.message : 'The configuration in YouTrack was written by a newer Vermilian.' };
  }
  if (found.kind === 'unavailable') {
    scheduleRetry(url, token);
    return { kind: 'failed', message: `The configuration article could not be checked (${found.message}).` };
  }

  // Edits made while this write runs stay unsaved.
  const writing = revision;
  if (!cache) return { kind: 'clean' };

  if (found.kind === 'article' && (found.article.id !== articleId || found.article.updated > lastReadUpdated)) {
    // Another machine wrote; merge theirs as base, overlay our boards.
    cache = mergeRemoteConfig(parseArticleConfig(found.article.content), cache);
    articleId = found.article.id;
    lastReadUpdated = found.article.updated;
    notify({ kind: 'remote-newer' });
  }

  const content = serialiseArticleConfig(cache);

  let written: { id: string; updated: number } | null = null;
  if (found.kind === 'article') {
    const result = await yt.updateVermilianArticle(url, token, found.article.id, content);
    if (result) written = { id: found.article.id, updated: result.updated };
  } else {
    const created = await yt.createVermilianArticle(url, token, content);
    if (created) written = { id: created.id, updated: created.updated };
  }
  if (epoch !== serverEpoch) return moved;
  if (written) {
    articleId = written.id;
    await rememberIdentity(target, written.id);
  }

  // Positive confirmation: read it back and compare.
  let verified = false;
  if (written) {
    const back = await yt.getVermilianArticle(url, token, written.id);
    if (epoch !== serverEpoch) return moved;
    verified = !!back && sameContent(back.content, content);
    if (back) lastReadUpdated = back.updated;
  }

  if (verified) {
    savedRevision = Math.max(savedRevision, writing);
    // Recovered after a prior failure — clear backoff and tell the renderer.
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryDelay = 0;
    if (writeHadFailure) {
      writeHadFailure = false;
      notify({ kind: 'write-recovered' });
    }
    return { kind: 'written' };
  }
  scheduleRetry(url, token);
  return {
    kind: 'failed',
    message: written
      ? 'YouTrack accepted the configuration save, but reading it back did not show it.'
      : 'YouTrack did not accept the configuration save.',
  };
}

// Exponential backoff (2s → 30s cap). Only the local cache and file hold the
// latest edit while retrying, so no data is lost; we just keep trying to push.
// No retry is started while activation holds the article frozen; unfreezing
// resumes it.
function scheduleRetry(url: string, token: string): void {
  if (!writeHadFailure) {
    writeHadFailure = true;
    notify({ kind: 'write-failed' });
  }
  if (frozen) return;
  retryDelay = retryDelay === 0 ? RETRY_BASE_MS : Math.min(retryDelay * 2, RETRY_MAX_MS);
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void _write(url, token);
  }, retryDelay);
}

// ─── Activation gate (VERM-53 review) ────────────────────────────────────────
//
// Activation calls, in order:
//   freezeForActivation()          edits refused, no new save or retry starts
//   settleForActivation(url, tok)  waits out any write in flight; if edits are
//                                  unsaved, writes them now and requires a
//                                  verified write — anything else refuses
//   … backup, migration, marker …
//   unfreezeAfterActivation(...)   in a finally; resumes any pending retry
//
// With no unsaved edits nothing is written, so a clean state never rewrites
// _vermilian-config. On refusal the unsaved edits stay in the cache and are
// retried after unfreezing, so nothing is lost.

export function freezeForActivation(): void {
  frozen = true;
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}

export type SettleResult = { ok: true; wrote: boolean } | { ok: false; message: string };

export async function settleForActivation(url: string, token: string): Promise<SettleResult> {
  if (!frozen) return { ok: false, message: 'Internal error: configuration edits were not paused before activation.' };
  await writeChain; // a write already running finishes first
  if (!hasUnsavedEdits()) return { ok: true, wrote: false };
  const r = await _write(url, token);
  if (r.kind === 'written' && !hasUnsavedEdits()) return { ok: true, wrote: true };
  const why = r.kind === 'blocked' || r.kind === 'failed' ? r.message : 'The latest configuration change is still unsaved.';
  return {
    ok: false,
    message:
      `Your latest configuration change could not be saved to YouTrack (${why}). Activation did not start, so the ` +
      'migration would not use an older configuration. Nothing was migrated; the change is kept and will be retried.',
  };
}

export function unfreezeAfterActivation(url: string, token: string): void {
  frozen = false;
  if (hasUnsavedEdits() && url && token) scheduleSave(url, token);
}

// ─── Flush (call on quit / before checkpoint) ────────────────────────────────

export async function flush(url: string, token: string): Promise<void> {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  await _write(url, token);
}

// Test-only: back to a fresh module state.
export function resetForTests(): void {
  server = null;
  serverEpoch++;
  loading = null;
  cache = null;
  articleId = null;
  lastReadUpdated = 0;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (retryTimer) clearTimeout(retryTimer);
  debounceTimer = null;
  retryTimer = null;
  retryDelay = 0;
  writeHadFailure = false;
  revision = 0;
  savedRevision = 0;
  writeChain = Promise.resolve();
  frozen = false;
}
