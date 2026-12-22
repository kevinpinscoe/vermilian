// Moving workspaces to this computer, the part before anything is applied
// (ADR-0015 D8 steps 1–3, VERM-251): the preflight, the migration source
// (a verified snapshot of the configuration articles and every local file),
// discovery from that snapshot, and the local data each workspace has here.
//
// The migration source is this computer's record of what was previewed, and
// migration applies from it, never from a second live read (VERM-252). It is
// written into a private temporary directory, every file flushed, sealed by
// a manifest of SHA-256 sums, renamed into place and verified by reading it
// back. Credential stores are never copied; nothing here reads a secret.

import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MIGRATION_ARTICLES_FILE,
  MIGRATION_MANIFEST_FILE,
  MIGRATION_MANIFEST_SEAL_FILE,
  MIGRATION_SOURCE_DATABASES,
  MIGRATION_SOURCE_DIRNAME,
  MIGRATION_SOURCE_KIND,
  MIGRATION_SOURCE_LOCAL_FILES,
  MIGRATION_SOURCE_SCHEMA,
  migrationSourceId,
  NO_LOCAL_DATA,
  parseMigrationManifest,
  type DiscoveredWorkspace,
  type MigrationSourceManifest,
  type PreflightRefusal,
  type SourceArticle,
  type SourceArticleRole,
  type SourceFileEntry,
  type WorkspaceLocalData,
} from '../../shared/machineLocalMigration';
import { STORAGE_MARKER_TITLE, type WorkspaceStorageMode } from '../../shared/storageActivation';
import { WORKSPACE_ARTICLE_PREFIX } from '../../shared/workspaceArticle';
import {
  buildMigrationTargets,
  CONFIG_ARTICLE_TITLE,
  globalMasterPlanArticleId,
  JIRA_PROFILE_ARTICLE_TITLE,
  MASTER_PLAN_ARTICLE_TITLE,
  parseJiraProfileSource,
  parseLegacyConfig,
} from '../../shared/workspaceMigration';
import { checkIntegrity } from './sqliteStore';
import { fsyncDirectory, fsyncFile } from './stateFiles';
import { listWorkspaceArticles, type WorkspaceArticleClient, type WorkspaceArticleListing, type WorkspaceArticleRecord } from './workspaceArticles';

// ─── Preflight (D8 step 1) ───────────────────────────────────────────────────

export interface PreflightFacts {
  local: { mode: WorkspaceStorageMode; corrupt: boolean };
  /** Blockers from the timer safeguard: recovery files, held or uncertain worklogs. */
  timerBlockers: string[];
  /** The state database (journal): ready, or why it is not. */
  journal: { state: 'ready' } | { state: 'damaged' | 'unavailable' | 'closed'; detail: string };
  unfinished: { state: 'known'; operations: Array<{ operationId: string; kind: string }> } | { state: 'unknown'; reason: string };
  /** False when no configuration YouTrack (server and token) is set up. */
  youtrackConfigured: boolean;
}

/**
 * Every reason the move cannot start. Empty means it may go on to the
 * snapshot, which refuses in its turn if the articles cannot be read or the
 * backup cannot be made. Changes nothing.
 */
export function migrationPreflight(f: PreflightFacts): PreflightRefusal[] {
  const out: PreflightRefusal[] = [];
  if (f.local.corrupt) {
    out.push({ code: 'local-state-unreadable', message: 'This computer\'s workspace-storage.json cannot be read, so its storage mode is not certain.' });
  } else if (f.local.mode === 'machine-local') {
    out.push({ code: 'already-machine-local', message: 'The workspaces have already moved to this computer.' });
  }
  for (const b of f.timerBlockers) out.push({ code: 'timer-worklogs', message: `${b}.` });
  if (f.journal.state !== 'ready') {
    out.push({ code: 'journal-unhealthy', message: `The state database is ${f.journal.state}: ${f.journal.detail}` });
  } else if (f.unfinished.state === 'unknown') {
    out.push({ code: 'journal-unhealthy', message: f.unfinished.reason });
  } else if (f.unfinished.operations.length > 0) {
    out.push({
      code: 'unfinished-operations',
      message: `${f.unfinished.operations.length} operation(s) are unfinished (${f.unfinished.operations.map((o) => o.kind).join(', ')}); finish or recover them first.`,
    });
  }
  if (!f.youtrackConfigured) {
    out.push({ code: 'youtrack-unreadable', message: 'The configuration YouTrack is not connected, so the workspace configuration cannot be read.' });
  }
  return out;
}

// ─── Reading the articles ────────────────────────────────────────────────────

export interface SourceArticleClient {
  /** `_vermilian-ws-*`, every page. */
  list(): Promise<WorkspaceArticleListing>;
  /** `_vermilian-config`, `_vermilian-jira-overlay`, `_vermilian-master-plan`. */
  listSources(): Promise<WorkspaceArticleListing>;
  /** `_vermilian-storage-activation`. */
  listMarkers(): Promise<WorkspaceArticleListing>;
}

function roleOf(summary: string): SourceArticleRole | null {
  if (summary.startsWith(WORKSPACE_ARTICLE_PREFIX)) return 'workspace';
  if (summary === CONFIG_ARTICLE_TITLE) return 'config';
  if (summary === JIRA_PROFILE_ARTICLE_TITLE) return 'jira-profile';
  if (summary === MASTER_PLAN_ARTICLE_TITLE) return 'master-plan';
  if (summary === STORAGE_MARKER_TITLE) return 'marker';
  return null;
}

/**
 * Every configuration article, read once: the workspace articles (per-workspace
 * storage), the legacy configuration and Jira overlay, the master plan and
 * the marker. Any listing that fails or is incomplete refuses the move.
 */
export async function readSourceArticles(
  client: SourceArticleClient,
  mode: 'legacy' | 'per-workspace',
): Promise<{ ok: true; articles: SourceArticle[] } | { ok: false; message: string }> {
  const listings = await Promise.all([
    mode === 'per-workspace' ? client.list() : Promise.resolve<WorkspaceArticleListing>({ ok: true, articles: [] }),
    client.listSources(),
    client.listMarkers(),
  ]);
  const failed = listings.find((l) => !l.ok);
  if (failed && !failed.ok) {
    return {
      ok: false,
      message: failed.reason === 'incomplete'
        ? 'YouTrack has too many articles in the VERM project to be sure every configuration article was read.'
        : 'YouTrack did not return the configuration articles.',
    };
  }
  const seen = new Set<string>();
  const articles: SourceArticle[] = [];
  for (const l of listings) {
    if (!l.ok) continue;
    for (const a of l.articles) {
      const role = roleOf(a.summary);
      if (!role || seen.has(a.id)) continue;
      seen.add(a.id);
      articles.push({ role, articleId: a.id, idReadable: a.idReadable ?? null, summary: a.summary, updated: a.updated, content: a.content });
    }
  }
  articles.sort((a, b) => (a.summary < b.summary ? -1 : a.summary > b.summary ? 1 : a.articleId < b.articleId ? -1 : 1));
  return { ok: true, articles };
}

// ─── The migration source (D8 step 2) ────────────────────────────────────────

export interface CaptureInput {
  dataDir: string;
  installationId: string;
  storageMode: 'legacy' | 'per-workspace';
  serverUrl: string;
  activeWorkspaceId: string | null;
  articles: SourceArticle[];
  now: Date;
  /** Test seam: runs before the rename that publishes the source. */
  beforePublish?: (tmpDir: string) => void;
}

export type CaptureResult =
  | { ok: true; dir: string; manifest: MigrationSourceManifest }
  | { ok: false; message: string };

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function writePrivateFile(file: string, data: Buffer | string): void {
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A row-count and integrity check that a database copy matches the live file it came from. */
function verifyDatabaseCopy(copyPath: string, live: DatabaseSync): void {
  const copy = new DatabaseSync(copyPath, { readOnly: true });
  try {
    const integrity = checkIntegrity(copy, 'full');
    if (!integrity.ok) throw new Error(`the copy failed its integrity check (${integrity.messages.join('; ')})`);
    const tables = (live.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of tables) {
      const q = `SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}"`;
      const a = (live.prepare(q).get() as { n: number }).n;
      const b = (copy.prepare(q).get() as { n: number }).n;
      if (a !== b) throw new Error(`table ${t} has ${b} rows in the copy and ${a} in the live database`);
    }
  } finally {
    copy.close();
  }
}

function copyDatabase(livePath: string, dest: string): void {
  const live = new DatabaseSync(livePath, { readOnly: true });
  try {
    // VACUUM INTO writes a single self-contained file (no -wal) from one read transaction.
    live.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    chmodSync(dest, 0o600);
    fsyncFile(dest);
    verifyDatabaseCopy(dest, live);
  } finally {
    live.close();
  }
}

function fileEntry(name: SourceFileEntry['name'], copied: string, original: string): SourceFileEntry {
  const st = statSync(original);
  const bytes = readFileSync(copied);
  return { name, present: true, sha256: sha256(bytes), size: bytes.length, mode: st.mode & 0o777, mtime: st.mtime.toISOString() };
}

/**
 * Writes the migration source and verifies it. Called inside the application
 * write gate, so no local write changes a file while it is copied. On any
 * failure nothing is left behind and the move does not start.
 */
export function captureMigrationSource(input: CaptureInput): CaptureResult {
  const root = join(input.dataDir, MIGRATION_SOURCE_DIRNAME);
  const sourceId = migrationSourceId(input.installationId, input.now);
  const finalDir = join(root, sourceId);
  const tmpDir = join(root, `.partial-${sourceId}`);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    if (existsSync(finalDir)) return { ok: false, message: `A migration source named ${sourceId} already exists; try again in a moment.` };
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { mode: 0o700 });

    const files: SourceFileEntry[] = [];
    const articlesJson = JSON.stringify(input.articles, null, 2);
    writePrivateFile(join(tmpDir, MIGRATION_ARTICLES_FILE), articlesJson);
    const ast = statSync(join(tmpDir, MIGRATION_ARTICLES_FILE));
    files.push({ name: MIGRATION_ARTICLES_FILE, present: true, sha256: sha256(articlesJson), size: Buffer.byteLength(articlesJson), mode: 0o600, mtime: ast.mtime.toISOString() });

    for (const name of MIGRATION_SOURCE_LOCAL_FILES) {
      const original = join(input.dataDir, name);
      if (!existsSync(original)) {
        files.push({ name, present: false });
        continue;
      }
      const bytes = readFileSync(original);
      writePrivateFile(join(tmpDir, name), bytes);
      const entry = fileEntry(name, join(tmpDir, name), original);
      if (entry.present && entry.sha256 !== sha256(bytes)) throw new Error(`${name} did not copy exactly`);
      files.push(entry);
    }
    for (const name of MIGRATION_SOURCE_DATABASES) {
      const original = join(input.dataDir, name);
      if (!existsSync(original)) {
        files.push({ name, present: false });
        continue;
      }
      copyDatabase(original, join(tmpDir, name));
      files.push(fileEntry(name, join(tmpDir, name), original));
    }

    const manifest: MigrationSourceManifest = {
      kind: MIGRATION_SOURCE_KIND,
      schema: MIGRATION_SOURCE_SCHEMA,
      sourceId,
      installationId: input.installationId,
      createdAt: input.now.toISOString(),
      storageMode: input.storageMode,
      serverUrl: input.serverUrl,
      activeWorkspaceId: input.activeWorkspaceId,
      files,
    };
    const manifestJson = JSON.stringify(manifest, null, 2);
    writePrivateFile(join(tmpDir, MIGRATION_MANIFEST_FILE), manifestJson);
    writePrivateFile(join(tmpDir, MIGRATION_MANIFEST_SEAL_FILE), `${sha256(manifestJson)}\n`);
    fsyncDirectory(tmpDir);
    input.beforePublish?.(tmpDir);
    renameSync(tmpDir, finalDir);
    fsyncDirectory(root);
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    return { ok: false, message: `The migration source could not be written, so nothing was changed: ${(err as Error).message}` };
  }
  const verified = verifyMigrationSource(finalDir);
  if (!verified.ok) {
    // Never left looking like a usable source.
    rmSync(finalDir, { recursive: true, force: true });
    return { ok: false, message: `The migration source did not verify, so nothing was changed: ${verified.problems.join('; ')}` };
  }
  return { ok: true, dir: finalDir, manifest: verified.manifest };
}

/**
 * Reads a migration source back and checks all of it: the manifest against
 * its seal, every file against its SHA-256 and size, every database's
 * integrity, every recorded absence, and that nothing else is in it.
 */
export function verifyMigrationSource(dir: string): { ok: true; manifest: MigrationSourceManifest } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  let manifestJson: string;
  let seal: string;
  try {
    manifestJson = readFileSync(join(dir, MIGRATION_MANIFEST_FILE), 'utf8');
    seal = readFileSync(join(dir, MIGRATION_MANIFEST_SEAL_FILE), 'utf8').trim();
  } catch {
    return { ok: false, problems: ['the manifest cannot be read'] };
  }
  if (sha256(manifestJson) !== seal) return { ok: false, problems: ['the manifest does not match its seal'] };
  const manifest = parseMigrationManifest(manifestJson);
  if (!manifest) return { ok: false, problems: ['the manifest is not a migration source manifest'] };
  if (manifest.sourceId !== basename(dir)) problems.push('the manifest names a different source');

  const expected = new Set<string>([MIGRATION_MANIFEST_FILE, MIGRATION_MANIFEST_SEAL_FILE]);
  const required = new Set<string>([MIGRATION_ARTICLES_FILE, ...MIGRATION_SOURCE_LOCAL_FILES, ...MIGRATION_SOURCE_DATABASES]);
  for (const f of manifest.files) {
    required.delete(f.name);
    const p = join(dir, f.name);
    if (!f.present) {
      if (existsSync(p)) problems.push(`${f.name} is recorded as absent but is present`);
      continue;
    }
    expected.add(f.name);
    let bytes: Buffer;
    try {
      bytes = readFileSync(p);
    } catch {
      problems.push(`${f.name} is missing`);
      continue;
    }
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256) {
      problems.push(`${f.name} does not match its recorded SHA-256`);
      continue;
    }
    if ((MIGRATION_SOURCE_DATABASES as readonly string[]).includes(f.name)) {
      try {
        const db = new DatabaseSync(p, { readOnly: true });
        try {
          const r = checkIntegrity(db, 'full');
          if (!r.ok) problems.push(`${f.name} failed its integrity check`);
        } finally {
          db.close();
        }
      } catch {
        problems.push(`${f.name} cannot be opened`);
      }
    }
  }
  for (const missing of required) problems.push(`${missing} is not recorded`);
  for (const name of readdirSync(dir)) if (!expected.has(name)) problems.push(`unexpected file ${name}`);
  if (problems.length === 0) {
    const articles = readArticles(dir);
    if (!articles) problems.push(`${MIGRATION_ARTICLES_FILE} is not a list of articles`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, manifest };
}

/** The articles a verified source holds. */
export function readArticles(dir: string): SourceArticle[] | null {
  try {
    const v = JSON.parse(readFileSync(join(dir, MIGRATION_ARTICLES_FILE), 'utf8')) as SourceArticle[];
    if (!Array.isArray(v)) return null;
    const ok = v.every((a) => typeof a?.articleId === 'string' && typeof a.summary === 'string' && typeof a.content === 'string' && typeof a.updated === 'number');
    return ok ? v : null;
  } catch {
    return null;
  }
}

// ─── Discovery from the source ───────────────────────────────────────────────

const asRecord = (a: SourceArticle): WorkspaceArticleRecord => ({ id: a.articleId, idReadable: a.idReadable ?? undefined, summary: a.summary, content: a.content, updated: a.updated });

function nameFromRaw(content: string): string {
  try {
    const v = JSON.parse(content) as { name?: unknown };
    return typeof v?.name === 'string' ? v.name : '';
  } catch {
    return '';
  }
}

/** The legacy layout's Jira workspace name, used when its Jira profile becomes a workspace. */
export const LEGACY_JIRA_WORKSPACE_NAME = 'Jira';

/**
 * Every workspace in the source, valid or not. Per-workspace storage: one per
 * `_vermilian-ws-*` title. Legacy storage: the workspaces of
 * `_vermilian-config`, plus a Jira workspace from the Jira profile, as the
 * per-workspace activation builds them (the same IDs).
 */
export async function discoverSourceWorkspaces(
  mode: 'legacy' | 'per-workspace',
  articles: SourceArticle[],
  serverUrl: string,
): Promise<{ ok: true; workspaces: DiscoveredWorkspace[]; notes: string[] } | { ok: false; message: string }> {
  if (mode === 'per-workspace') {
    const records = articles.filter((a) => a.role === 'workspace');
    const client = { list: async () => ({ ok: true as const, articles: records.map(asRecord) }) } as unknown as WorkspaceArticleClient;
    const listed = await listWorkspaceArticles(client);
    if (!listed.ok) return { ok: false, message: listed.message };
    const workspaces = listed.workspaces.map((e): DiscoveredWorkspace => {
      if (e.status === 'ok') return { workspaceId: e.workspaceId, name: e.document.name, source: e.articleId, document: e.document, errors: [], message: null };
      if (e.status === 'invalid') {
        const raw = records.find((r) => r.articleId === e.articleId);
        return { workspaceId: e.workspaceId, name: raw ? nameFromRaw(raw.content) : '', source: e.articleId, document: null, errors: e.errors, message: e.message };
      }
      return { workspaceId: e.workspaceId, name: '', source: e.articleIds.join(', '), document: null, errors: [], message: e.message };
    });
    return { ok: true, workspaces, notes: [] };
  }

  const configs = articles.filter((a) => a.role === 'config');
  const jiras = articles.filter((a) => a.role === 'jira-profile');
  if (configs.length !== 1) return { ok: false, message: `Expected exactly one ${CONFIG_ARTICLE_TITLE} article, found ${configs.length}.` };
  if (jiras.length > 1) return { ok: false, message: `Expected at most one Jira profile article, found ${jiras.length}.` };
  const parsed = parseLegacyConfig(configs[0].content);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const jira = jiras[0] ? parseJiraProfileSource(jiras[0].articleId, jiras[0].content) : ({ kind: 'none' } as const);
  const masterPlans = articles.filter((a) => a.role === 'master-plan').map((a) => ({ id: a.articleId, idReadable: a.idReadable ?? undefined, summary: a.summary, content: a.content, updated: a.updated }));
  const plan = globalMasterPlanArticleId(masterPlans);
  if (!plan.ok) return { ok: false, message: plan.message };
  const built = buildMigrationTargets(parsed.config, jira, serverUrl, { jiraWorkspaceName: LEGACY_JIRA_WORKSPACE_NAME }, plan.articleId);
  const workspaces = built.targets.map((t): DiscoveredWorkspace =>
    t.kind === 'doc'
      ? { workspaceId: t.document.workspaceId, name: t.document.name, source: configs[0].articleId, document: t.document, errors: [], message: null }
      : { workspaceId: t.item.workspaceId, name: t.item.name, source: configs[0].articleId, document: null, errors: t.item.errors ?? [], message: t.item.message },
  );
  const notes: string[] = [];
  if (jira.kind === 'invalid') notes.push(`${jira.message} It is kept in the migration source.`);
  if (built.notMigrated.boards.length || built.notMigrated.dismissals.length) {
    notes.push('Some boards or dismissals in the old shared configuration belong to no workspace; they are kept in the migration source.');
  }
  return { ok: true, workspaces, notes };
}

// ─── Local data per workspace (from the source's copies) ─────────────────────

function emptyLocal(): WorkspaceLocalData {
  return { ...NO_LOCAL_DATA, preferences: [] };
}

/**
 * Runway rows (tickets, sections, notes), Jira Desk entries and dismissals
 * from the source's copy of runway-metadata.sqlite, and per-workspace
 * preferences from its copy of app-config.json. Read from the source, never
 * the live files, so the preview is what will be applied. (The legacy import,
 * VERM-254, applies nothing to these stores and names the live files.)
 */
export function localDataByWorkspace(dir: string, manifest: { files: ReadonlyArray<{ name: string; present: boolean }> }, preferenceKeys: readonly string[]): Record<string, WorkspaceLocalData> {
  const out: Record<string, WorkspaceLocalData> = {};
  const at = (id: string) => (out[id] ??= emptyLocal());
  const present = (name: string) => manifest.files.some((f) => f.name === name && f.present);

  if (present('runway-metadata.sqlite')) {
    const db = new DatabaseSync(join(dir, 'runway-metadata.sqlite'), { readOnly: true });
    try {
      const has = (t: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined;
      if (has('runway_item')) {
        for (const r of db.prepare('SELECT workspace_id AS w, kind AS k, COUNT(*) AS n FROM runway_item GROUP BY workspace_id, kind').all() as Array<{ w: string; k: string; n: number }>) {
          const l = at(r.w);
          if (r.k === 'issue') l.runwayTickets += r.n;
          else if (r.k === 'section') l.runwaySections += r.n;
          else if (r.k === 'note') l.runwayNotes += r.n;
        }
      }
      if (has('runway_entry')) {
        for (const r of db.prepare('SELECT workspace_id AS w, COUNT(*) AS n FROM runway_entry GROUP BY workspace_id').all() as Array<{ w: string; n: number }>) at(r.w).deskEntries += r.n;
      }
      if (has('dismissal')) {
        for (const r of db.prepare('SELECT workspace_id AS w, COUNT(*) AS n FROM dismissal GROUP BY workspace_id').all() as Array<{ w: string; n: number }>) at(r.w).jiraDismissals += r.n;
      }
    } finally {
      db.close();
    }
  }

  if (present('app-config.json')) {
    try {
      const cfg = JSON.parse(readFileSync(join(dir, 'app-config.json'), 'utf8')) as Record<string, unknown>;
      for (const key of preferenceKeys) {
        const map = cfg[key];
        if (typeof map !== 'object' || map === null || Array.isArray(map)) continue;
        for (const id of Object.keys(map)) at(id).preferences.push(key);
      }
    } catch {
      // An unreadable settings copy shows no preferences; the file itself is kept.
    }
  }
  return out;
}
