import { ipcMain, dialog, shell, app, BrowserWindow } from 'electron';
import type { TrackerLinkTypesResult } from '../shared/workspacePrerequisites';
import type { StandupWorkspace } from '../shared/standup';
import { classifyTicketReadError, classifyTrackerListError, trackerIpcError, TrackerReadError, type CredentialFailureDetail } from '../shared/ticketAvailability';
import { createJiraProviderCache } from './services/jiraProviderCache';
import { createTrackerContext, credentialMaterial, SUPERSEDED } from './services/trackerContext';
import { heldTicketReadsForTests, releaseTicketReadsForTests, setTicketFaultsForTests, ticketReadsForTests, type TicketFault } from './api/fakeTicketFaults';
import { EMPTY_UNSAVED_STATE, normaliseUnsavedState, type QuitChoice, type QuitScope, type UnsavedQuitRequest, type UnsavedState } from '../shared/quitGuard';
import { createUnsavedStateQuery } from './services/unsavedStateQuery';
import { generateWorkspaceStandup, getWorkspaceDailyReview, type WorkspaceReportSourceDeps } from './services/workspaceStandup';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { BackupSources } from './services/backupArchive';
import { RESTORE_STAGING_DIRNAME, replaceRunwayData, type RestoreDeps } from './services/backupRestore';
import { NO_WORKSPACE_MESSAGE, resolveWorkspaceYouTrackConnection, type WorkspaceYouTrackConnection, type YouTrackUnavailableCode } from './services/workspaceYouTrack';
import {
  activateWorkspaceStorage,
  authorizeConfigWrite,
  returnToLegacyStorage,
  storageStatus,
  type ActivationDeps,
  type StorageActivationClient,
  enableSharedMembership,
  disableSharedMembership,
  type SharedMembershipResult,
} from './services/storageActivation';
import {
  type ActivationResult,
  type RollbackResult,
  type StorageGuard,
  type StorageStatusView,
  MACHINE_LOCAL_GUARD,
  storageWriteGuard,
  minimumBuildRefusalMessage,
  MACHINE_LOCAL_WRITES_PENDING,
  isDocumentStorage,
  sharedMembershipOn,
} from '../shared/storageActivation';
import { listLocalWorkspaces, readLocalWorkspace } from './services/machineLocalWorkspaces';
import { inImmediateTransaction } from './services/sqliteStore';
import { WorkspaceStore, WorkspaceCheckRefusedError, getWorkspaceIn, insertWorkspaceDocumentIn, type LocalEditResult, type LocalWorkspaceEdit, type WorkspaceRead, type WorkspaceState, type WorkspaceWriteCheck } from './services/workspaceStore';
import { planLayoutWrites, planWorkspaceDelete } from '../shared/workspaceLayout';
import { e2eFakeCredentialAllowed } from '../shared/e2eFakeCredentials';
import type { ConfigSyncStatus, WorkspaceMovePreviewResult } from '../shared/ipc';
import {
  IPC,
  type CredentialStatus,
  type CredentialKind,
  type EncryptPlaintextResult,
  type SaveSecretResult,
  type CredentialRefWriteResult,
  type WorkspaceCredentialCheck,
  type TestYouTrackArgs,
  type TestYouTrackResult,
  type TestClaudeArgs,
  type TestClaudeResult,
  type SaveJiraProfileResult,
  type TestJiraArgs,
  type TestJiraResult,
  type ListJiraIssuesResult,
  type GetWorklogTypesArgs,
  type GetIssuesArgs,
  type SearchIssuesArgs,
  type PatchIssueArgs,
  type RunwayGetArgs,
  type RunwayUpdateArgs,
  type RunwayResult,
  type RunwayListArgs,
  type RunwayListResult,
  type RunwayExportSnapshotResult,
  type RunwayImportPreviewResult,
  type RunwayImportConfirmArgs,
  type StateRestoreApplyArgs,
  type RunwayImportConfirmResult,
  type MoveIssueArgs,
  type CreateIssueArgs,
  type CreateIssueResult,
  type CreateFieldOptionsArgs,
  type CreateFieldOptionsResult,
  type ProjectFieldValuesArgs,
  type ProjectFieldValuesResult,
  type AiCreateTaskArgs,
  type AiCreateTaskResult,
  type StandupGenerateArgs,
  type StandupGenerateResult,
  type StandupSaveArgs,
  type StandupSaveResult,
  type TimerCheckpointData,
  type TimerRecoveryReport,
  type TimerStopResult,
  type UncertainWorklogAction,
  type UncertainWorklogResult,
  type HeldWorklogAction,
  type HeldWorklogResult,
  type GetRecommendationArgs,
  type GetRecommendationResult,
  type PostRecommendationAuditArgs,
  type PostRecommendationAuditResult,
  type DailyReviewGetArgs,
  type DailyReviewGetResult,
} from '../shared/ipc';
import { maybeBuildAuditComment } from '../shared/recommendationAudit';
import * as fakeYouTrackForE2E from './api/fakeYouTrack';
import { e2eProcessLaunches } from './e2eProcessRecorder';
import { createPriorityOrders } from './services/priorityOrders';
import { createTaskService, AI_CREATE_WORKSPACE_CHANGED_MESSAGE } from './services/createTask';
import { runwayWorkspaceTracker } from '../shared/runwayItem';
import type { AppConfig } from '../shared/config';
import { pruneStaleProjectIds, type VermilianConfig } from '../shared/workspace';
import { planBoardSave } from '../shared/boardSave';
import { applyWorkspaceSettings } from '../shared/workspaceSettings';
import { readConfig, recoverSettings, setSettingsDamageNotifier, settingsDamage, WORKSPACE_KEYED, writeConfig } from './services/config';
import {
  buildMigrationPreview,
  resolveMigrationSelection,
  type MigrationApplyRequest,
  type MigrationApplyResult,
  type MigrationCredentialStatus,
  type MigrationRecoveryAction,
  type MigrationRecoveryResult,
  type MigrationRecoveryStatus,
  type MigrationSourceManifest,
  type PreflightRefusal,
  type SourceArticle,
} from '../shared/machineLocalMigration';
import { captureMigrationSource, discoverSourceWorkspaces, localDataByWorkspace, migrationPreflight, readArticles, readSourceArticles, verifyMigrationSource } from './services/migrationSource';
import type { SettingsDamage, SettingsRecoveryAction, SettingsRecoveryResult } from '../shared/settingsRecovery';
import {
  saveSecret,
  loadSecretWithSources,
  hasSecretWithSources,
  resolveLegacySecret,
  legacySecretStorage,
  encryptPlaintextSecrets,
  credentialSourceIO,
  openBaoClient,
  clearLegacySecret,
  saveCredentialRefSecret,
  clearCredentialRefSecret,
  listCredentialRefBlobs,
  getBackend,
  isSecure,
  FILES,
} from './services/credentials';
import { LayoutUnreadableError, layoutCacheDamaged, readWorkspaceConfig, writeWorkspaceConfig } from './services/workspaceConfig';
import {
  readStoredActiveWorkspaceId,
  writeStoredActiveWorkspaceId,
  activeWorkspaceGeneration,
  onActiveWorkspaceGeneration,
  workspaceStorageMode,
  readLocalStorageState,
  writeLocalStorageState,
  writeActivationBackup,
  readActivationBackup,
  resetLocalStorageStateCache,
} from './services/activeWorkspace';
import { MIGRATION_KILL_POINTS, WorkspaceMigration, migrationSourceDir, readPrecommitFacts, type MigrationKillPoint, type MigrationSourceView } from './services/workspaceMigrationApply';
import {
  backendContextOf,
  buildActiveContext,
  resolveActiveWorkspace,
  resolveActiveWorkspaceId,
  workspacesFromDocuments,
  type ActiveWorkspaceContext,
  type SetActiveWorkspaceResult,
  type WorkspaceChoice,
  type WorkspaceStorageMode,
} from '../shared/activeWorkspace';
import { MIGRATED_YOUTRACK_CREDENTIAL_REF } from '../shared/workspaceMigration';
import { youtrack } from './api/client';
import { createYouTrackProvider, type YouTrackProvider } from './providers/youtrackProvider';
import { IS_E2E } from './e2e';
import { claude } from './api/claudeClient';
import * as standupService from './services/standup';
import * as checkpoint from './services/timerCheckpoint';
import type { PostOutcome } from './services/timerCheckpoint';
import * as articleConfig from './services/articleConfig';
import { getActiveWorkspaceMasterPlan, getMasterPlanState } from './services/masterPlan';
import type { MasterPlanState } from '../shared/masterPlan';
import * as jiraProfile from './services/jiraProfile';
import { createContowerClient, type ContowerWorkspaceTarget } from './services/contowerClient';
import os from 'node:os';
import * as workspaceArticles from './services/workspaceArticles';
import type { WorkspaceArticleClient } from './services/workspaceArticles';
import { youtrackStorageActivationClient, youtrackWorkspaceArticleClient, youtrackWorkspaceMigrationClient } from './api/workspaceArticleClient';
import * as workspaceMigration from './services/workspaceMigration';
import { checkWorkspaceCredential, credentialRefStatus, resolveWorkspaceCredential } from './services/credentialResolver';
import { aiCredentialRefOf, e2eFakeAnthropicKeyAllowed } from '../shared/workspaceAi';
import { beginWorkspaceAiOperation, type WorkspaceAiOperation } from './services/workspaceAiKey';
import { createJiraProvider, type JiraProvider } from './providers/jiraProvider';
import { backendChangeProblem } from '../shared/workspaceSetup';
import type {
  CredentialRefStatusResult,
  GetWorkspaceJiraIssueDetailResult,
  SearchWorkspaceJiraIssuesResult,
  ListWorkspaceJiraBoardsResult,
  GetWorkspaceJiraMyAccountIdResult,
  GetWorkspaceJiraIssuesResult,
  GetWorkspaceJiraRecentlyUpdatedResult,
  ListWorkspaceJiraProjectsResult,
  ListWorkspaceJiraStatusesResult,
} from '../shared/ipc';
import {
  LEGACY_CREDENTIAL_REFS,
  isLegacyCredentialRef,
  blobFilenameFor,
  checkCredentialValue,
  legacyRefForBlob,
  openBaoSourceFor,
  selectSource,
  sourcesFor,
  type CredentialRefStatus,
} from '../shared/credentialRefs';
import {
  OPENBAO_REASON_TEXT,
  SETTINGS_SCOPE_ID,
  checkOpenBaoConnection,
  defaultOpenBaoBinding,
  describeOpenBaoTest,
  sanitiseOpenBaoScopes,
  type OpenBaoConnection,
  type OpenBaoMigrationResult,
  type OpenBaoReferenceState,
  type OpenBaoScope,
  type OpenBaoScopeConfig,
  type OpenBaoScopeState,
  type OpenBaoTestResult,
  type OpenBaoWriteResult,
} from '../shared/openbao';
import { cleanupBlocker, migrateToOpenBao } from './services/openbaoMigration';
import { generateWorkspaceId, isCredentialRef, workspaceBoardIds, workspaceProjectIds, validateWorkspaceDocument, type CredentialRef } from '../shared/workspaceSchema';
import { isJiraIssueKey, jiraProjectKeyOf } from '../shared/jiraBoardIssue';
import { e2eFakeJiraTokenAllowed, isJiraUnauthorized, type WorkspaceJiraFailure } from '../shared/jiraConnection';
import type { WorkspaceMigrationOptions, WorkspaceMigrationResult } from '../shared/workspaceMigration';
import type {
  ListWorkspaceArticlesResult,
  ReadWorkspaceArticleResult,
  SaveWorkspaceArticleResult,
  WorkspaceDiscoveryFailure,
} from '../shared/workspaceArticle';
import type { WorkspaceDocument } from '../shared/workspaceSchema';
import { checkTrackerCredentialBinding, trackerBindingChanged, trackerBindingWriteRefusal, type LegacyTrackerIdentities } from '../shared/trackerIdentity';
import { MIGRATED_JIRA_CREDENTIAL_REF } from '../shared/workspaceMigration';
import { jira } from './api/jiraClient';
import { FAKE_JIRA_BAD_TOKEN } from './api/fakeJira';
import * as fakeJiraForE2E from './api/fakeJira';
import * as fakeClaudeForE2E from './api/fakeClaude';
import { normaliseJiraProfile, type JiraProfile } from '../shared/jiraProfile';
import { jiraIssueUrl, toJiraIssueRow, youtrackIssueUrl } from '../shared/jiraIssue';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openRunwayDb, RUNWAY_DB_FILENAME } from './services/runwayDb';
import { StateStore, timerSafeguardParticipant, timerWorklogBlockers } from './services/stateStore';
import { isRecoveredWorkspaceUnconfirmedIn } from './services/workspaceRecovery';
import {
  confirmRecoveredWorkspace,
  destinationCredentialParticipant,
  recoveredWorkspaceFacts,
  recoveredWorkspaceViews,
  workspaceIdentityParticipant,
} from './services/workspaceRecoveryConfirmation';
import { unconfirmedRecoveredWorkspaceMessage, type ConfirmRecoveredWorkspaceResult, type RecoveredWorkspacesResult } from '../shared/workspaceRecovery';
import { applicationWriteGate, setWriteGateLockSource, WorkspaceWriteRefusedError, type WriteScope } from './services/applicationWriteGate';
import { withFreshBindingCheck } from './services/localBindingWrite';
import { OperationJournal } from './services/operationJournal';
import { PUBLICATION_STEPS, type PublicationStep } from './services/stateBackup';
import { defaultSnapshotFileName, exportRunwaySnapshot, runwayRowCounts } from './services/runwaySnapshot';
import {
  RUNWAY_BACKUP_DIRNAME,
  RUNWAY_BACKUP_KEEP,
  RUNWAY_IMPORT_STAGING_DIRNAME,
  RunwayImportError,
  importRunwaySnapshot,
  pruneRunwayBackups,
  runwayImportWarnings,
  writeRunwayBackup,
} from './services/runwayImport';
import { RunwayImportSession } from './services/runwayImportSession';
import {
  createJiraRunwayStore,
  createYouTrackRunwayStore,
  storeForIssue,
  type JiraRunwayMetadataStore,
  type RunwayStores,
} from './services/runwayStore';
import { createRunwayItemStore, type RunwayItemStore } from './services/runwayItemStore';
import { createRunwayItemHandlers } from './services/runwayItemIpc';
import { createRunwayClearRecoveryStore } from './services/runwayClear';
import { createRunwayAddByReference } from './services/runwayAddByReference';
import { createRunwayImportIdentify, createRunwayImportMatch, type RunwayImportConnection } from './services/runwayImportMatch';
import { readRunwayMarkdownFile } from './services/runwayMarkdownFile';
import { exportRunwayMarkdownToFile } from './services/runwayMarkdownExport';
import { answeredWithin, knownExportWorkspace, SessionWorkspaces } from './services/runwayExportWorkspace';
import { writeFileAtomic } from './services/atomicFile';
import { createRunwayMarkdownApply, trackerConnectionKey, type ApplyWorkspaceStore } from './services/runwayMarkdownApply';
import type { LegacyWorkspaceEditDeps } from './services/legacyWorkspaceEdit';
import { createLegacyApplyWorkspaces, createPerWorkspaceApplyWorkspaces } from './services/runwayApplyWorkspaces';
import { RUNWAY_MARKDOWN_EXTENSIONS, type RunwayMarkdownOpenResult } from '../shared/runwayImport';
import {
  createRunwayTicketFetch,
  jiraRunwayReader,
  youtrackRunwayReader,
  type RunwayReaderResult,
} from './services/runwayTicketFetch';
import { createFieldIdentityStore, youtrackServerKey } from './services/fieldIdentity';
import { jiraRunwayLookup, readAdmittedJiraIssue, type JiraAdmissionScope } from './providers/jiraAdmission';
import type { NamespacedIssueId, TrackerKind } from '../shared/tracker';
import { defaultBoardConfig, dismissalKey, type BoardConfig, type Dismissals, type NotThisWeekDismissal } from '../shared/boardConfig';

// Quit-protection state (set by renderer when timer is running).
let quitProtected = false;

export function isQuitProtected(): boolean {
  return quitProtected;
}

export function forceQuit(): void {
  quitProtected = false; // allow the quit to proceed without interception
  app.quit();
}

// Fixed, not configurable — PLAN.md "Scope and window — fixed, not
// configurable". Matches Stand-up's own default window.
const DAILY_REVIEW_COMPLETED_WINDOW_HOURS = 48;

export function sendQuitRequested(): void {
  BrowserWindow.getAllWindows()[0]?.webContents.send('timer:quit-requested');
}

// ─── Quitting with unsaved changes (VERM-123, shared/quitGuard.ts) ──────────
// The renderer reports what a quit would lose; window.ts asks before quitting.
let unsavedState: UnsavedState = EMPTY_UNSAVED_STATE;
// The user's answer to the prompt, consumed by the quit it starts.
let quitChoice: QuitChoice | null = null;

export function getUnsavedState(): UnsavedState {
  return unsavedState;
}

export function clearUnsavedState(): void {
  unsavedState = EMPTY_UNSAVED_STATE;
}

// The cached state can lag the renderer (VERM-230): ask it before acting on a
// clean one. Settled with the cached state when the window cannot answer.
const unsavedQuery = createUnsavedStateQuery();

/**
 * Follows whether `win`'s page can answer a question about unsaved state.
 * Called as the window is created, before its page loads: a renderer that is
 * already unresponsive, or a page still loading, never answers, and the
 * events that say so have fired before the question is asked.
 */
export function watchUnsavedAnswers(win: BrowserWindow): void {
  let unresponsive = false;
  let loading = false;
  const update = () => unsavedQuery.setAnswerable(!unresponsive && !loading);
  const cannotAnswer = () => {
    update();
    unsavedQuery.settleAll(unsavedState);
  };
  win.on('unresponsive', () => { unresponsive = true; cannotAnswer(); });
  win.on('responsive', () => { unresponsive = false; update(); });
  // A new page loses a question in flight; it can answer once it has loaded.
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    loading = true;
    cannotAnswer();
  });
  win.webContents.on('did-finish-load', () => { loading = false; update(); });
  win.on('closed', cannotAnswer);
  win.webContents.on('render-process-gone', cannotAnswer);
  win.webContents.on('destroyed', cannotAnswer);
}

export function currentUnsavedState(): Promise<UnsavedState> {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
    return Promise.resolve(unsavedState);
  }
  return unsavedQuery.ask((id) => win.webContents.send('quit:unsaved-query', id), () => unsavedState);
}

export function takeQuitChoice(): QuitChoice | null {
  const c = quitChoice;
  quitChoice = null;
  return c;
}

// What the last prompt was about, so its answer closes only the window when
// that is all it asked about (macOS).
let promptScope: QuitScope = 'quit';

export function sendUnsavedQuitRequested(request: UnsavedQuitRequest): void {
  promptScope = request.scope;
  BrowserWindow.getAllWindows()[0]?.webContents.send('quit:unsaved-requested', request);
}

// window.ts handles an answer to a window-close prompt; set once at start-up.
let windowChoiceHandler: ((choice: QuitChoice) => void) | null = null;
export function setWindowChoiceHandler(fn: (choice: QuitChoice) => void): void {
  windowChoiceHandler = fn;
}

// Every YouTrack tracker call goes through the TrackerProvider binding
// (VERM-27): the client is unchanged, and `youtrack` is still the e2e fake
// under VERMILIAN_E2E.
function youtrackTracker(url: string, token: string): YouTrackProvider {
  return createYouTrackProvider(youtrack, url, token);
}

// VERM-168: post a worklog and classify the answer (see classifyWorklogError).
async function postWorklogClassified(issueId: string, minutes: number, worklogType: string): Promise<PostOutcome> {
  let yt: Awaited<ReturnType<typeof trackerConnection>>;
  try {
    yt = await trackerConnection(await readConfig());
  } catch (e) {
    return { kind: 'refused', cause: 'not-sent', error: (e as { message?: string })?.message ?? 'No YouTrack connection.' };
  }
  if (!yt.ok) return { kind: 'refused', cause: 'not-sent', error: yt.error };
  try {
    await youtrackTracker(yt.url, yt.token).postWorklog(issueId, minutes, worklogType);
    return { kind: 'ok' };
  } catch (e) {
    return checkpoint.classifyWorklogError(e);
  }
}

// VERM-207: held time after an authentication failure is sent again only once
// YouTrack accepts the credential. Reads the current user; never posts.
async function checkWorklogCredential(): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const yt = await trackerConnection(await readConfig());
    if (!yt.ok) return { ok: false, error: yt.error };
    await youtrackTracker(yt.url, yt.token).getCurrentUser();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as { message?: string })?.message ?? 'The credential check failed.' };
  }
}

// Helpers — load credentials via the three-source chain (command → file → safeStorage).
export async function loadYtToken(cfg?: AppConfig): Promise<string | null> {
  if (IS_E2E) return 'e2e-token';
  const c = cfg ?? (await readConfig());
  return loadSecretWithSources(FILES.youtrackToken, c.youtrackTokenCommand, c.youtrackTokenFile);
}
// The YouTrack connection for issue operations (VERM-53, responsibility 8).
// Legacy storage: the Settings server and token, as before. Per-workspace
// storage: the active workspace's own server and credential reference,
// resolved with no fallback; a failure leaves the operation unavailable.
// Configuration articles are never read through this — they always use the
// Settings connection (loadYtToken).
type TrackerConnection = WorkspaceYouTrackConnection;
let activeWorkspaceTrackerConnection: (cfg: AppConfig) => Promise<TrackerConnection> = async () => ({
  ok: false,
  error: 'The active workspace is not available yet.',
  code: 'no-workspace',
});
async function trackerConnection(cfg: AppConfig): Promise<TrackerConnection> {
  if (isDocumentStorage(workspaceStorageMode())) return activeWorkspaceTrackerConnection(cfg);
  // The ticket is taken before resolution (VERM-248 final review), so an
  // obsolete resolution never replaces the identity a newer one recorded.
  const ticket = trackerContext.begin('youtrack:legacy');
  const token = await loadYtToken(cfg);
  const yt: TrackerConnection = cfg.youtrackUrl && token ? { ok: true, url: cfg.youtrackUrl, token } : { ok: false, error: 'YouTrack is not configured.', code: 'credential', credential: LEGACY_MISSING };
  trackerContext.observe('youtrack:legacy', ['legacy', ...connectionMaterial(yt)], ticket);
  return yt;
}

// The tracker context of the affected reads (VERM-204, services/trackerContext.ts):
// every connection resolved for them is observed, and a change is pushed to
// the renderer, which keys those reads by the context id.
const trackerContext = createTrackerContext({
  generation: activeWorkspaceGeneration,
  onChange: (id) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('tracker:context-changed', id);
    }
  },
});
/** The tracker context id a renderer read sent in its arguments, if any. */
function contextOf(args: unknown): unknown {
  return typeof args === 'object' && args !== null ? (args as { context?: unknown }).context : undefined;
}
onActiveWorkspaceGeneration(() => trackerContext.current());
// A YouTrack connection that did not open is a typed failure, never an empty
// answer (VERM-233): an unresolved credential is not a project with no issues.
// The message names the reference at most, never a value, command or path.
// Only a workspace with no YouTrack backend (a Jira workspace) has genuinely
// no YouTrack data.
// A missing or failed credential says which (VERM-233 review): missing, or a
// configured source that failed, with the workspace and reference named.
function youtrackUnavailable(yt: { error: string; code: YouTrackUnavailableCode; credential?: CredentialFailureDetail }): Error {
  if (yt.code === 'no-workspace') return trackerIpcError({ message: yt.error });
  return trackerIpcError(new TrackerReadError({
    scope: 'connection',
    cause: 'credential',
    status: null,
    message: yt.error,
    ...(yt.credential ? { credential: yt.credential } : {}),
  }));
}
// The Settings YouTrack token (legacy storage): no workspace, no reference.
const LEGACY_MISSING: CredentialFailureDetail = { kind: 'missing', credentialRef: null, workspaceId: null };
function connectionMaterial(yt: TrackerConnection): unknown[] {
  return yt.ok ? [yt.url, credentialMaterial(yt.token)] : ['unavailable', yt.error];
}
async function loadJiraToken(cfg?: AppConfig): Promise<string | null> {
  if (IS_E2E) return 'e2e-jira-token';
  return jiraProfile.loadJiraToken(cfg ?? (await readConfig()));
}
async function loadClaudeKey(cfg?: AppConfig): Promise<string | null> {
  if (IS_E2E) return 'e2e-claude-key';
  const c = cfg ?? (await readConfig());
  return loadSecretWithSources(FILES.claudeKey, c.claudeKeyCommand, c.claudeKeyFile);
}

// Runway metadata stores (ADR-0011 §6, VERM-37). The SQLite database is
// opened on first Jira use, in userData, and closed when the app quits.
// YouTrack never touches it, so a database problem cannot affect the
// existing YouTrack Focus fields.
let runwayDb: DatabaseSync | null = null;
let jiraRunwayStore: JiraRunwayMetadataStore | null = null;

const youtrackRunwayStore = createYouTrackRunwayStore({
  async readFields(issueId) {
    const yt = await trackerConnection(await readConfig());
    if (!yt.ok) throw new Error(yt.error);
    return (await youtrackTracker(yt.url, yt.token).getIssueDetail(issueId)).fields;
  },
  async patch(issueId, field, value) {
    const yt = await trackerConnection(await readConfig());
    if (!yt.ok) throw new Error(yt.error);
    await youtrackTracker(yt.url, yt.token).patchIssue(issueId, field, value);
  },
});

const runwayStores: RunwayStores = {
  youtrack: youtrackRunwayStore,
  get jira(): JiraRunwayMetadataStore {
    return openJiraRunwayStore().store;
  },
};

// Opens the Runway database on first use. The snapshot export (VERM-50)
// shares this one connection, so it backs up exactly what the store sees.
function openJiraRunwayStore(): { db: DatabaseSync; store: JiraRunwayMetadataStore } {
  if (!runwayDb || !jiraRunwayStore) {
    runwayDb = openRunwayDb(path.join(app.getPath('userData'), RUNWAY_DB_FILENAME));
    jiraRunwayStore = createJiraRunwayStore(runwayDb);
  }
  return { db: runwayDb, store: jiraRunwayStore };
}

// Runway writes and the snapshot import (VERM-51) run one at a time through
// this gate, so no write can land between the import's backup and its
// replacement. The import session owns the preview/confirm lifecycle: one
// pending preview, one active import that exclusively owns its staged copy,
// and refusal of previews and confirmations while an import runs — enforced
// here in the main process, for every window.
// Since VERM-247 this is the one application write gate (applicationWriteGate.ts):
// every local write passes it, and it checks workspace locks inside its turn.
const runwayGate = applicationWriteGate;

// ─── State database (VERM-175, ADR-0014 §4–§7) ──────────────────────────────
// Opened once, at start-up, by the process that owns the data directory
// (VERM-174), before any IPC is served. A damaged database is preserved and
// left in place; journal-dependent operations then refuse (requireJournal),
// and local Runway edits go ahead only while the workspace locks can still be
// read independently (runwayEdit).
let stateStore: StateStore | null = null;

// e2e only: makes one backup publication step fail, so the isolated e2e
// suite can show that a failed backup is never counted. Compiled out of every
// non-e2e package.
function e2eBackupFaults(): Partial<Record<PublicationStep, () => void>> | undefined {
  if (!(__VERMILIAN_E2E_BUILD__ && IS_E2E)) return undefined;
  const step = process.env.VERMILIAN_E2E_STATE_BACKUP_FAULT as PublicationStep | undefined;
  if (!step || !(PUBLICATION_STEPS as readonly string[]).includes(step)) return undefined;
  return {
    [step]: () => {
      throw new Error(`the ${step} step failed (e2e fault injection)`);
    },
  };
}

// e2e only (VERM-246): workspaces for a machine-local computer, written into
// the state database before any IPC is served. A JSON array of
// { document, state? }; a workspace already stored is left as it is.
// Compiled out of every non-e2e package.
function e2eSeedMachineLocalWorkspaces(store: StateStore): void {
  if (!(__VERMILIAN_E2E_BUILD__ && IS_E2E)) return;
  const raw = process.env.VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES;
  if (!raw) return;
  const db = store.requireJournal('Seeding e2e workspaces');
  const at = new Date().toISOString();
  inImmediateTransaction(db, () => {
    for (const seed of JSON.parse(raw) as Array<{ document: WorkspaceDocument; state?: WorkspaceState }>) {
      if (getWorkspaceIn(db, seed.document.workspaceId)) continue;
      insertWorkspaceDocumentIn(db, seed.document, at, { state: seed.state ?? 'ready' });
    }
  });
}

// ─── Workspaces recovered from another computer (VERM-259, D3) ───────────────

/**
 * Whether a workspace's credential reference resolves on this computer: null
 * when it does, or why not. Runs the configured source as a read would; the
 * value goes nowhere. Used for another computer's workspaces only.
 */
async function credentialResolvesHere(doc: WorkspaceDocument): Promise<string | null> {
  const credentialRef = doc.backend.credentialRef;
  if (credentialRef === null) return 'The workspace names no credential reference.';
  const r = await resolveWorkspaceCredential({ workspaceId: doc.workspaceId, credentialRef }, await readConfig(), credentialSourceIO);
  if (r.ok) return null;
  if (IS_E2E && e2eFakeCredentialAllowed(credentialRef, r.reason)) return null;
  return r.message;
}

/**
 * Why nothing may be sent to `doc`'s tracker because it was recovered from
 * another computer's state database and is not confirmed yet, or null. Only
 * machine-local storage reads workspaces from the state database. Fails
 * closed: when the record cannot be read, the tracker is not used.
 */
async function recoveredWorkspaceRefusal(doc: WorkspaceDocument): Promise<string | null> {
  if (workspaceStorageMode() !== 'machine-local') return null;
  const store = stateStore;
  try {
    if (!store) throw new Error('the state database is not open');
    const unconfirmed = await store.run(() =>
      isRecoveredWorkspaceUnconfirmedIn(store.requireJournal('Checking for a workspace recovered from another computer'), doc.workspaceId),
    );
    return unconfirmed ? unconfirmedRecoveredWorkspaceMessage(doc.name) : null;
  } catch (err) {
    return `Whether "${doc.name}" was recovered from another computer cannot be checked (${(err as Error).message}), so nothing is sent to its tracker.`;
  }
}

/** Opens the state database. Called once by initialize(), before registerIpc(). */
export function openStateStore(): void {
  const dataDir = app.getPath('userData');
  stateStore = new StateStore({
    dataDir,
    participants: [
      timerSafeguardParticipant(dataDir),
      // Another computer's backup (VERM-259, ADR-0014 §2): its workspaces are
      // listed for exact confirmation, and its credential references are
      // resolved against this computer, never copied or rebound.
      workspaceIdentityParticipant(),
      destinationCredentialParticipant(credentialResolvesHere),
    ],
    // A check that is missing refuses every restore rather than passing it.
    requiredParticipants: ['timer-worklogs', 'workspace-identity', 'destination-credentials'],
    backupFaults: e2eBackupFaults(),
    // Restore, salvage and start new take the application write gate before
    // the store's queue (VERM-247): no write overlaps a database replacement.
    writeGate: applicationWriteGate,
  });
  const status = stateStore.open();
  if (status.state !== 'ready') console.error(`State database ${status.state}: ${status.detail}`);
  else e2eSeedMachineLocalWorkspaces(stateStore);
  app.on('will-quit', () => stateStore?.close());
}

/** The one operation journal (VERM-176), over the state store. */
let operationJournal: OperationJournal | null = null;

// ─── Moving workspaces to this computer: apply and recovery (VERM-252) ───────

/** What startup found about an interrupted move; settled once the journal is checked. */
let moveStartup: Promise<MigrationRecoveryStatus> | null = null;
let resolveMoveStartup: (() => void) | null = null;
const moveStartupChecked = new Promise<void>((resolve) => {
  resolveMoveStartup = resolve;
});

// e2e only: kills the process (no clean shutdown) at one step boundary of a
// move, so the isolated e2e suite can show the next start's recovery.
// Compiled out of every non-e2e package.
function e2eMoveKill(): ((point: MigrationKillPoint) => void) | undefined {
  if (!(__VERMILIAN_E2E_BUILD__ && IS_E2E)) return undefined;
  const at = process.env.VERMILIAN_E2E_MIGRATION_KILL as MigrationKillPoint | undefined;
  if (!at || !(MIGRATION_KILL_POINTS as readonly string[]).includes(at)) return undefined;
  return (point) => {
    if (point === at) process.kill(process.pid, 'SIGKILL');
  };
}

/** A verified migration source and the workspaces it holds (the preview's own discovery). */
async function loadMoveSource(dir: string): Promise<{ ok: true; view: MigrationSourceView } | { ok: false; message: string }> {
  const v = verifyMigrationSource(dir);
  if (!v.ok) return { ok: false, message: `The migration source does not verify (${v.problems.join('; ')}). Nothing was changed.` };
  const articles = readArticles(dir) ?? [];
  const found = await discoverSourceWorkspaces(v.manifest.storageMode, articles, v.manifest.serverUrl);
  if (!found.ok) return { ok: false, message: found.message };
  return { ok: true, view: { dir, manifest: v.manifest, articles, workspaces: found.workspaces } };
}

function moveService(): WorkspaceMigration | null {
  if (!stateStore || stateStore.status().state !== 'ready' || !operationJournal) return null;
  const dataDir = app.getPath('userData');
  const store = stateStore;
  return new WorkspaceMigration({
    store,
    // Complete before the commit point: the move's preflight, read now; the
    // window's timer protection says whether a timer is running.
    precommitFacts: async (view) => readPrecommitFacts(dataDir, store, view, quitProtected),
    journal: operationJournal,
    dataDir,
    storageFile: path.join(dataDir, 'workspace-storage.json'),
    onStorageWritten: resetLocalStorageStateCache,
    loadSource: loadMoveSource,
    kill: e2eMoveKill(),
  });
}

/**
 * The active workspace of a migration source: the one stored on this
 * computer, otherwise the one Vermilian shows (the old shared
 * configuration's hint), with a note saying so.
 */
function moveActiveWorkspaceId(manifest: MigrationSourceManifest, articles: SourceArticle[], docs: WorkspaceDocument[]): { id: string | null; note: string | null } {
  if (manifest.activeWorkspaceId !== null) return { id: manifest.activeWorkspaceId, note: null };
  const config = articles.find((a) => a.role === 'config');
  let hint: string;
  try {
    const v = config ? (JSON.parse(config.content) as { activeWorkspaceId?: unknown }) : null;
    hint = typeof v?.activeWorkspaceId === 'string' ? v.activeWorkspaceId : '';
  } catch {
    hint = '';
  }
  const shown = resolveActiveWorkspace(docs.map((d) => ({ id: d.workspaceId, order: d.order })), '', hint).id;
  return shown
    ? { id: shown, note: `No active workspace was stored on this computer; ${shown}, the workspace Vermilian shows, is treated as active.` }
    : { id: null, note: null };
}

/** Files the preview was built from that must be unchanged when the move applies. */
const MOVE_LIVE_FILES = ['workspace-storage.json', 'active-workspace.json'] as const;

function liveFileChanges(dataDir: string, manifest: MigrationSourceManifest): string[] {
  const changed: string[] = [];
  for (const name of MOVE_LIVE_FILES) {
    const entry = manifest.files.find((f) => f.name === name);
    let bytes: Buffer | null;
    try {
      bytes = readFileSync(path.join(dataDir, name));
    } catch {
      bytes = null;
    }
    if (!entry) changed.push(name);
    else if (!entry.present) {
      if (bytes !== null) changed.push(name);
    } else if (bytes === null || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) changed.push(name);
  }
  return changed;
}

/** The operation journal, for the components that own consequential operations. */
export function getOperationJournal(): OperationJournal | null {
  return operationJournal;
}

/**
 * After the window is up, never blocking start-up: interrupted operations are
 * listed and settled from their own records (never replayed; VERM-176), then
 * the daily backup, retention and compaction run.
 */
export function runStateMaintenance(): void {
  const store = stateStore;
  if (!store) return;
  void (async () => {
    if (store.status().state === 'ready') {
      operationJournal = new OperationJournal(store);
      try {
        const report = await operationJournal.settleInterrupted();
        if (report.interrupted.length > 0) {
          console.warn(
            `Interrupted operations: ${report.interrupted.map((o) => `${o.operationId} ${o.kind} ${o.status}`).join('; ')}. ` +
              `Settled from their records: ${report.settled.map((s) => `${s.operationId} -> ${s.to}`).join('; ') || 'none'}. ` +
              `Awaiting reconciliation: ${report.needsReconciliation.join(', ') || 'none'}.`,
          );
        }
      } catch (e) {
        console.error('Interrupted operations could not be settled:', e);
      }
      // An interrupted move (VERM-252): verified and finished after its commit
      // point, otherwise left for Kevin. In the write gate's exclusive turn.
      const wm = moveService();
      moveStartup = wm ? applicationWriteGate.exclusive(() => wm.startup()) : Promise.resolve({ state: 'unavailable', message: 'The state database is not open.' });
      moveStartup.catch((e: unknown) => console.error('An interrupted move could not be checked:', e));
    } else {
      moveStartup = Promise.resolve({ state: 'unavailable', message: `The state database is ${store.status().state}.` });
    }
    resolveMoveStartup?.();
    await store.maintenance();
  })().catch((e: unknown) => console.error('State database maintenance failed:', e));
}

// ADR-0014 §5 (VERM-247): every local write goes ahead only when the
// workspaces it may change can be shown to be unlocked. A Runway write names
// its workspace; one that names none (snapshot import, Markdown Apply) is
// checked against every workspace. The gate reads the locks from the state
// database; with none open, every workspace write is refused.
// A machine-local workspace-storage.json this build refuses (a newer or an
// unreadable minimum build, R1) makes every workspace's lock unknown, so
// every workspace write is refused and the data is left untouched.
setWriteGateLockSource(() => {
  const refused = localDataRefusal();
  return refused ? { lockState: () => ({ state: 'unknown' as const, reason: refused }) } : stateStore;
});

/** Why this computer's machine-local data is refused by this build, or null (R1). */
function localDataRefusal(): string | null {
  const local = readLocalStorageState();
  if (local.state.mode !== 'machine-local' || !local.corrupt) return null;
  return minimumBuildRefusalMessage(local.refusal ?? 'invalid-minimum-build', local.state.minimum_build ?? null).replace(/\.$/, '');
}
const runwayEditGate = applicationWriteGate;

function stateFailure(e: unknown): { ok: false; error: string; code?: string } {
  const err = e as { message?: string; code?: unknown };
  return { ok: false, error: err.message ?? 'State database request failed', code: typeof err.code === 'string' ? err.code : undefined };
}

async function stateCall<T>(work: (store: StateStore) => T | Promise<T>): Promise<{ ok: true; result: T } | { ok: false; error: string; code?: string }> {
  try {
    if (!stateStore) throw new Error('The state database is not open');
    return { ok: true, result: await work(stateStore) };
  } catch (e) {
    return stateFailure(e);
  }
}
let runwayImportSession: RunwayImportSession | null = null;

function importSession(): RunwayImportSession {
  runwayImportSession ??= new RunwayImportSession({
    stagingDir: path.join(app.getPath('userData'), RUNWAY_IMPORT_STAGING_DIRNAME),
  });
  return runwayImportSession;
}

// E2E only: holds a confirmed import between its backup and the replacement
// for this many milliseconds, so tests can send overlapping IPC requests
// while it is active. Ignored outside VERMILIAN_E2E.
// Holds the first-launch layout save (legacy storage, while the main process
// holds no layout yet) for this long before it is stored, so the window in
// which the rail shows a layout the main process does not hold is wide enough
// to reproduce every time (VERM-191). Later saves are not held. Ignored
// outside VERMILIAN_E2E.
function e2eFirstLayoutSaveHoldMs(): number {
  if (!IS_E2E) return 0;
  const ms = Number(process.env.VERMILIAN_E2E_FIRST_LAYOUT_SAVE_HOLD_MS ?? 0);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function e2eImportHoldMs(): number {
  if (!IS_E2E) return 0;
  const ms = Number(process.env.VERMILIAN_E2E_RUNWAY_IMPORT_HOLD_MS ?? 0);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// The Runway order store (VERM-80/81) on the same connection, so the
// snapshot export and import see exactly the rows it writes.
let runwayItemStore: RunwayItemStore | null = null;
function openRunwayItemStore(): RunwayItemStore {
  runwayItemStore ??= createRunwayItemStore(openJiraRunwayStore().db);
  return runwayItemStore;
}

function closeRunwayDb(): void {
  runwayImportSession?.shutdown();
  runwayDb?.close();
  runwayDb = null;
  jiraRunwayStore = null;
  runwayItemStore = null;
}

function runwayFailure(e: unknown): { ok: false; error: string; code?: string } {
  const err = e as { message?: string; code?: unknown };
  return {
    ok: false,
    error: err.message ?? 'Runway metadata request failed',
    // RunwayStoreError / RunwayDbError codes ('rank-taken', 'newer-schema', ...).
    code: typeof err.code === 'string' ? err.code : undefined,
  };
}

// The import preview's replacement warnings (VERM-79), computed through the
// write gate so they see the live data as it stands after any queued write.
function previewWarnings(db: DatabaseSync, staged: { exportedAt: string | null; stagedPath: string }) {
  return runwayGate.exclusive(() => runwayImportWarnings(db, staged));
}

function notifySyncStatus(status: ConfigSyncStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('config:sync-status', status);
  }
}

export function registerIpc(): void {
  // VERM-126: ConTower client calls received, for the e2e boundary test.
  let contowerCalls = 0;
  // Broadcast config-sync lifecycle events to every open renderer window so it
  // can surface toasts / banners (write failures, conflicts, version mismatch).
  articleConfig.setStatusNotifier(notifySyncStatus);

  // Issue operations under per-workspace storage use the active workspace's
  // own YouTrack connection, resolved with no fallback (VERM-53).
  activeWorkspaceTrackerConnection = async (cfg) => {
    const workspaceId = (await activeWorkspaceContext()).workspaceId;
    const ticket = trackerContext.begin(`youtrack:${workspaceId}`); // before resolution (VERM-248 final review)
    const yt = await workspaceYouTrackConnection(await perWorkspaceDocument(workspaceId), cfg);
    // Scoped by workspace: a switch is a new generation, not a changed connection.
    trackerContext.observe(`youtrack:${workspaceId}`, ['per-workspace', workspaceId, ...connectionMaterial(yt)], ticket);
    return yt;
  };

  ipcMain.handle(IPC.getConfig, (): Promise<AppConfig> => readConfig());

  ipcMain.handle(IPC.saveConfig, async (_e, patch: Partial<AppConfig>, entries: unknown) => {
    // Per-reference sources change only through setCredentialRefSources, one
    // reference at a time, so a stale full map can never overwrite another
    // reference's entry.
    // OpenBao scopes likewise change only through their own handlers (VERM-64).
    // Nor per-workspace entries: each is a change to the list as it is now (VERM-167).
    const {
      credentialSources: _ignored, openbaoScopes: _ignoredBao,
      defaultAssignees: _ignoredAssignees, allTasksSorts: _ignoredSorts, kanbanSorts: _ignoredKanban,
      runwayHostFilters: _ignoredHostFilters,
      ...rest
    } = (patch ?? {}) as Partial<AppConfig>;
    void [_ignored, _ignoredBao, _ignoredAssignees, _ignoredSorts, _ignoredKanban, _ignoredHostFilters];
    const changes = Array.isArray(entries) ? entries : [];
    const credentialFields = ['youtrackUrl', 'youtrackTokenCommand', 'youtrackTokenFile', 'jiraTokenCommand', 'jiraTokenFile'] as const;
    const before = await readConfig();
    const saved = await writeConfig((current) => ({ ...rest, ...applyWorkspaceSettings(current, changes) }));
    if (saved && credentialFields.some((f) => f in rest && before[f] !== saved[f])) credentialsChanged();
    // The configuration article belongs to one server (VERM-167).
    if (saved?.youtrackUrl) articleConfig.bindServer(saved.youtrackUrl);
    return { ok: true };
  });

  // A settings file that cannot be read (VERM-166): services/config.ts.
  setSettingsDamageNotifier(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('settings:damage-changed');
    }
  });
  ipcMain.handle(IPC.getSettingsDamage, (): Promise<SettingsDamage | null> => settingsDamage());
  ipcMain.handle(
    IPC.recoverSettings,
    async (_e, action: SettingsRecoveryAction, confirmed: unknown): Promise<SettingsRecoveryResult> => {
      const r = await recoverSettings(action, confirmed === true);
      const { youtrackUrl } = await readConfig();
      if (r.ok && youtrackUrl) articleConfig.bindServer(youtrackUrl);
      return r;
    },
  );

  ipcMain.handle(
    IPC.credentialStatus,
    async (): Promise<CredentialStatus> => {
      if (IS_E2E) {
        return {
          hasYouTrackToken: true,
          hasClaudeKey: true,
          hasJiraToken: true,
          backend: 'e2e',
          secure: true,
          plaintext: [],
          undecryptable: [],
        };
      }
      const cfg = await readConfig();
      const plaintext: CredentialKind[] = [];
      const undecryptable: CredentialKind[] = [];
      for (const [kind, filename, command, file] of [
        ['youtrack', FILES.youtrackToken, cfg.youtrackTokenCommand, cfg.youtrackTokenFile],
        ['claude', FILES.claudeKey, cfg.claudeKeyCommand, cfg.claudeKeyFile],
        ['jira', FILES.jiraToken, cfg.jiraTokenCommand, cfg.jiraTokenFile],
      ] as const) {
        const storage = await legacySecretStorage(filename);
        // A plain-text copy is reported even when a command or file is the
        // source in use: it is still a secret on disk in the clear.
        if (storage === 'plaintext') plaintext.push(kind);
        else if (
          storage === 'undecryptable' && !command.trim() && !file.trim()
          && !openBaoSourceFor(legacyRefForBlob(filename) ?? '', SETTINGS_SCOPE_ID, cfg)
        ) undecryptable.push(kind);
      }
      return {
        plaintext,
        undecryptable,
        hasYouTrackToken: await hasSecretWithSources(
          FILES.youtrackToken,
          cfg.youtrackTokenCommand,
          cfg.youtrackTokenFile,
        ),
        hasClaudeKey: await hasSecretWithSources(
          FILES.claudeKey,
          cfg.claudeKeyCommand,
          cfg.claudeKeyFile,
        ),
        hasJiraToken: await jiraProfile.hasJiraToken(cfg),
        backend: getBackend(),
        secure: isSecure(),
      };
    },
  );

  ipcMain.handle(
    IPC.encryptPlaintextCredentials,
    async (): Promise<EncryptPlaintextResult> => {
      if (IS_E2E) return { encrypted: 0, failed: 0 };
      const r = await encryptPlaintextSecrets();
      return { encrypted: r.encrypted.length, failed: r.failed.length };
    },
  );

  ipcMain.handle(
    IPC.saveYouTrackToken,
    (_e, token: string): Promise<SaveSecretResult> =>
      changingCredentials(() => saveSecret(FILES.youtrackToken, token)),
  );

  ipcMain.handle(
    IPC.saveClaudeKey,
    (_e, key: string): Promise<SaveSecretResult> => saveSecret(FILES.claudeKey, key),
  );

  ipcMain.handle(
    IPC.testYouTrack,
    async (_e, args: TestYouTrackArgs): Promise<TestYouTrackResult> => {
      let token: string | null = null;
      try {
        token = args.token?.trim() || null;
        if (!token) {
          // The same resolution the app uses, so a broken source fails here
          // too instead of passing on a lower one (VERM-57).
          const cfg = await readConfig();
          const r = IS_E2E
            ? ({ ok: true, value: 'e2e-token' } as const)
            : await resolveLegacySecret(FILES.youtrackToken, cfg.youtrackTokenCommand, cfg.youtrackTokenFile);
          if (!r.ok) return { ok: false, message: `${r.message} Check the token settings, or paste a token.` };
          token = r.value;
        }
        const displayName = await youtrackTracker(args.url, token).getCurrentUser();
        return { ok: true, displayName };
      } catch (e) {
        const err = e as { status?: number; message?: string };
        let message = err.message ?? 'Connection failed.';
        // Never echo the credential back to the renderer
        if (token && message.includes(token)) {
          message = message.replace(token, '[redacted]');
        }
        return { ok: false, status: err.status, message };
      }
    },
  );

  ipcMain.handle(
    IPC.getWorklogTypes,
    async (_e, args: GetWorklogTypesArgs): Promise<string[]> => {
      const cfg = await readConfig();
      const url = args.url || cfg.youtrackUrl;
      const token =
        args.token ||
        (await loadSecretWithSources(
          FILES.youtrackToken,
          cfg.youtrackTokenCommand,
          cfg.youtrackTokenFile,
        ));
      if (!url || !token) return ['Development'];
      return youtrackTracker(url, token).getWorklogTypes();
    },
  );

  ipcMain.handle(
    IPC.testClaude,
    async (_e, args: TestClaudeArgs): Promise<TestClaudeResult> => {
      let key = args.key?.trim() || null;
      if (!key) {
        const cfg = await readConfig();
        const r = IS_E2E
          ? ({ ok: true, value: 'e2e-claude-key' } as const)
          : await resolveLegacySecret(FILES.claudeKey, cfg.claudeKeyCommand, cfg.claudeKeyFile);
        if (!r.ok) return { ok: false, error: `${r.message} Check the key settings, or paste a key.` };
        key = r.value;
      }
      if (key.includes('...')) return { ok: false, error: 'Key looks like a masked preview — paste the full key from console.anthropic.com or your password manager.' };
      const result = await claude.testKey(key, args.model);
      // Never echo the key back in an error message.
      if (!result.ok && result.error && key && result.error.includes(key)) {
        return { ok: false, error: result.error.replace(key, '[redacted]') };
      }
      return result;
    },
  );

  // Null when YouTrack is not configured or unreachable: the Jira section then
  // starts empty rather than blocking Settings, which must always open.
  ipcMain.handle(IPC.getJiraProfile, async (): Promise<JiraProfile | null> => {
    // The legacy Jira profile is a configuration article: never read on a machine-local computer (VERM-246).
    if (workspaceStorageMode() === 'machine-local') return null;
    try {
      const cfg = await readConfig();
      const token = await loadYtToken(cfg);
      if (!cfg.youtrackUrl || !token) return null;
      return await jiraProfile.getJiraProfile(cfg.youtrackUrl, token);
    } catch {
      return null;
    }
  });

  ipcMain.handle(
    IPC.saveJiraProfile,
    async (_e, input: Partial<JiraProfile>): Promise<SaveJiraProfileResult> => {
      if (workspaceStorageMode() === 'machine-local') return { ok: false, message: MACHINE_LOCAL_WRITES_PENDING };
      try {
        const cfg = await readConfig();
        const token = await loadYtToken(cfg);
        if (!cfg.youtrackUrl || !token) {
          return { ok: false, message: 'Connect YouTrack first — the Jira profile is stored there.' };
        }
        const profile = await jiraProfile.saveJiraProfile(cfg.youtrackUrl, token, input);
        return { ok: true, profile };
      } catch (e) {
        const code = (e as { message?: string }).message;
        if (code === 'JIRA_PROFILE_INVALID') {
          return { ok: false, message: 'Enter an https site URL and an account email.' };
        }
        if (code === 'JIRA_PROFILE_WRITE_FAILED') {
          return { ok: false, message: 'YouTrack did not accept the update to the Jira profile.' };
        }
        return { ok: false, message: code ?? 'Saving the Jira profile failed.' };
      }
    },
  );

  ipcMain.handle(
    IPC.saveJiraToken,
    (_e, token: string): Promise<SaveSecretResult> => changingCredentials(() => saveSecret(FILES.jiraToken, token)),
  );

  ipcMain.handle(
    IPC.testJira,
    async (_e, args: TestJiraArgs): Promise<TestJiraResult> => {
      const profile = normaliseJiraProfile(args.profile);
      const givenCloudId = args.profile.cloudId?.trim() ?? '';
      if (!profile) {
        return { ok: false, reason: 'invalid-profile', cloudId: givenCloudId, message: 'Enter an https site URL and an account email.' };
      }
      let token = args.token?.trim() || null;
      if (!token) {
        const cfg = await readConfig();
        const r = IS_E2E
          ? ({ ok: true, value: 'e2e-jira-token' } as const)
          : await resolveLegacySecret(FILES.jiraToken, cfg.jiraTokenCommand, cfg.jiraTokenFile);
        if (!r.ok) {
          return { ok: false, reason: 'no-token', cloudId: profile.cloudId, message: `${r.message} Check the token settings, or paste a token.` };
        }
        token = r.value;
      }
      const r = await jira.probeJiraToken(profile, token);
      if (r.ok) {
        // A scoped token can pass /myself and still lack what the board reads
        // need (VERM-59): check each with one minimal read.
        const base = r.kind === 'scoped' ? jira.gatewayApiBase(r.cloudId) : jira.siteApiBase(profile.siteUrl);
        const missingScopes = await jira.missingJiraScopes(base, profile.email, token);
        return { ok: true, kind: r.kind, cloudId: r.cloudId, displayName: r.account.displayName, missingScopes };
      }
      // Never echo the credential back to the renderer.
      const message = r.message.includes(token) ? r.message.split(token).join('[redacted]') : r.message;
      return { ok: false, reason: r.reason, cloudId: r.cloudId, message, status: r.status };
    },
  );

  ipcMain.handle(IPC.listMyJiraIssues, async (): Promise<ListJiraIssuesResult> => {
    const NOT_CONFIGURED = 'Jira is not set up. Open Settings and fill in the Jira section.';
    let token: string | null = null;
    try {
      const cfg = await readConfig();
      if (isDocumentStorage(workspaceStorageMode())) {
        // The active Jira workspace's own connection and credential
        // reference, with no fallback to the Settings Jira token (VERM-53).
        const doc = await perWorkspaceDocument((await activeWorkspaceContext()).workspaceId);
        if (doc?.backend.kind !== 'jira') return { ok: false, reason: 'not-configured', message: 'The active workspace is not a Jira workspace.' };
        const { siteUrl, email, cloudId, credentialRef } = doc.backend;
        const refused = await trackerBindingRefusal(doc, null, cfg);
        if (refused) return { ok: false, reason: 'not-configured', message: refused };
        const r = await resolveWorkspaceCredential({ workspaceId: doc.workspaceId, credentialRef }, cfg, credentialSourceIO);
        if (r.ok) token = r.value;
        else if (IS_E2E && credentialRef && e2eFakeCredentialAllowed(credentialRef, r.reason)) token = 'e2e-jira-token';
        else return { ok: false, reason: 'not-configured', message: r.message };
        const profile = { siteUrl, email, cloudId };
        const issues = await jira.searchMyOpenIssues(profile, token);
        return { ok: true, siteUrl, issues: issues.map((i) => toJiraIssueRow(i, siteUrl)) };
      }
      const ytToken = await loadYtToken(cfg);
      if (!cfg.youtrackUrl || !ytToken) return { ok: false, reason: 'not-configured', message: NOT_CONFIGURED };
      const profile = await jiraProfile.getJiraProfile(cfg.youtrackUrl, ytToken);
      token = await loadJiraToken(cfg);
      if (!profile || !token) return { ok: false, reason: 'not-configured', message: NOT_CONFIGURED };
      const issues = await jira.searchMyOpenIssues(profile, token);
      return { ok: true, siteUrl: profile.siteUrl, issues: issues.map((i) => toJiraIssueRow(i, profile.siteUrl)) };
    } catch (e) {
      let message = (e as { message?: string }).message ?? 'Loading Jira issues failed.';
      // Never echo the credential back to the renderer.
      if (token && message.includes(token)) message = message.split(token).join('[redacted]');
      return { ok: false, reason: 'error', message };
    }
  });

  // Task creation (VERM-115) on the active workspace's own YouTrack
  // connection, never another credential.
  const createTask = createTaskService({
    activeWorkspaceId: async () => (await activeWorkspaceContext()).workspaceId ?? '',
    generation: activeWorkspaceGeneration,
    // The named workspace's own connection — never whichever workspace is
    // active when the call happens to run. Legacy storage has one shared
    // Settings connection.
    async connection(workspaceId) {
      const cfg = await readConfig();
      const yt = isDocumentStorage(workspaceStorageMode())
        ? await workspaceYouTrackConnection(await perWorkspaceDocument(workspaceId), cfg)
        : await trackerConnection(cfg);
      if (!yt.ok) return { ok: false, error: yt.error };
      const tracker = youtrackTracker(yt.url, yt.token);
      return {
        ok: true,
        readMetadata: (projectId) => tracker.getProjectFieldMetadata(projectId),
        create: (payload) => tracker.createIssue(payload),
      };
    },
  });

  ipcMain.handle(
    IPC.aiCreateTask,
    async (_e, args: AiCreateTaskArgs): Promise<AiCreateTaskResult> => {
      // Bound to the workspace the request came from, as read before the AI
      // operation begins (VERM-115): every project-field read uses that
      // workspace's connection, and stops if the user switches away.
      const bound = await createTask.origin(args.workspaceId);
      const ai = await beginAi(args.workspaceId);
      if (!ai.ok) return { ok: false, error: ai.error };
      if (!bound.ok || bound.origin.workspaceId !== ai.workspaceId) return { ok: false, error: AI_CREATE_WORKSPACE_CHANGED_MESSAGE };
      const cfg = await readConfig();
      const known = typeof args.projectId === 'string' && args.projectId ? args.projectId : '';
      return createTask.aiCreate(bound.origin, known, (allowed) =>
        ai.send((key) => claude.extractTaskFields(key, args.description, args.projects, cfg.modelForCreate, allowed)),
      );
    },
  );

  ipcMain.handle(IPC.pickFolder, async (): Promise<string | null> => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle(IPC.openUserData, async (): Promise<void> => {
    await shell.openPath(app.getPath('userData'));
  });

  ipcMain.handle(IPC.getProjects, async () => {
    const cfg = await readConfig();
    const yt = await trackerConnection(cfg);
    if (!yt.ok) {
      if (yt.code === 'not-youtrack') return [];
      throw youtrackUnavailable(yt);
    }
    try {
      return await youtrackTracker(yt.url, yt.token).getProjects();
    } catch (e) {
      // youtrack.ts throws a plain { status, message } object, which Electron
      // would turn into "[object Object]" — once the reason a dead token gave
      // an empty board with no explanation. Classified as a list read (VERM-233
      // review): 401, 403, no answer, timeout and 5xx are each typed, so the
      // renderer names each one and never takes any of them for no projects.
      throw trackerIpcError(new TrackerReadError(classifyTrackerListError(e)));
    }
  });

  // The legacy store: _vermilian-config, with the local file as fallback.
  async function loadLegacyWorkspaceConfig(): Promise<VermilianConfig | null> {
    // Try Article first. If it hasn't hydrated yet, wait briefly (bounded)
    // rather than immediately falling back to the local file — serving that
    // stale fallback to the renderer is what let one machine's pre-rebuild
    // project ids get echoed back through a later save and clobber the
    // shared Article for every machine. See RUNBOOK.md.
    let cached = articleConfig.getWorkspaceConfig();
    if (!cached) {
      const cfg = await readConfig();
      const token = await loadYtToken(cfg);
      if (cfg.youtrackUrl && token) {
        await articleConfig.waitForLoad(cfg.youtrackUrl, token);
        cached = articleConfig.getWorkspaceConfig();
      }
    }
    if (cached) return cached;
    return readWorkspaceConfig();
  }

  // Every workspace this machine can switch to, from whichever store the
  // activation gate selects (shared/activeWorkspace.ts), plus the legacy
  // activeWorkspaceId as a read-only hint for the first resolution.
  async function workspaceChoices(): Promise<{
    choices: WorkspaceChoice[];
    legacyHint: string;
    configuredServerUrl: string;
    /** False when the workspace list could not be read (VERM-123). */
    listingOk: boolean;
  }> {
    const cfg = await readConfig();
    if (isDocumentStorage(workspaceStorageMode())) {
      const listed = await workspaceListing();
      const docs = listed?.ok
        ? listed.workspaces.flatMap((e) => (e.status === 'ok' ? [e.document] : []))
        : [];
      return {
        choices: docs.map((d) => ({
          id: d.workspaceId,
          name: d.name,
          order: d.order,
          backend: backendContextOf(d),
          aiCredentialRef: aiCredentialRefOf('per-workspace', d),
        })),
        legacyHint: articleConfig.getWorkspaceConfig()?.activeWorkspaceId ?? '',
        configuredServerUrl: cfg.youtrackUrl,
        listingOk: Boolean(listed?.ok),
      };
    }
    // An unreadable layout cache is a failed listing, not an empty one (VERM-166).
    let listingOk = true;
    const legacy = await loadLegacyWorkspaceConfig().catch((e: unknown) => {
      if (!(e instanceof LayoutUnreadableError)) throw e;
      listingOk = false;
      return null;
    });
    return {
      choices: (legacy?.workspaces ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        order: w.order,
        backend: { kind: 'youtrack', serverUrl: cfg.youtrackUrl, credentialRef: MIGRATED_YOUTRACK_CREDENTIAL_REF },
        aiCredentialRef: aiCredentialRefOf('legacy', null),
      })),
      legacyHint: legacy?.activeWorkspaceId ?? '',
      configuredServerUrl: cfg.youtrackUrl,
      // The legacy store is local: an absent config is a fresh install, not a failure.
      listingOk,
    };
  }

  // A workspace's stand-up inputs — its backend and folders — from whichever
  // store the activation gate selects; null when it does not exist (VERM-48).
  async function standupWorkspace(workspaceId: string): Promise<StandupWorkspace | null> {
    if (isDocumentStorage(workspaceStorageMode())) {
      const doc = await perWorkspaceDocument(workspaceId);
      return doc ? { id: doc.workspaceId, backend: backendContextOf(doc), folders: doc.folders, youtrackProjects: doc.youtrackProjects } : null;
    }
    const legacy = await loadLegacyWorkspaceConfig();
    const ws = legacy?.workspaces.find((w) => w.id === workspaceId);
    return ws ? { id: ws.id, backend: null, folders: ws.folders } : null;
  }

  // The stand-up and Daily Review data source (VERM-114,
  // services/workspaceStandup.ts): one connection rule for both callers.
  function workspaceReportSource(cfg: AppConfig): WorkspaceReportSourceDeps {
    return {
      storage: workspaceStorageMode(),
      loadWorkspace: standupWorkspace,
      connectWorkspace: async (id) => workspaceYouTrackConnection(await perWorkspaceDocument(id), cfg),
      legacyConnection: async () => {
        const token = await loadYtToken(cfg);
        return cfg.youtrackUrl && token ? { ok: true, url: cfg.youtrackUrl, token } : { ok: false, error: 'YouTrack not configured.', code: 'credential', credential: LEGACY_MISSING };
      },
      tracker: (url, token) => youtrackTracker(url, token),
    };
  }

  // One per-workspace document by ID, or null.
  async function perWorkspaceDocument(workspaceId: string): Promise<WorkspaceDocument | null> {
    if (!workspaceId) return null;
    const listed = await workspaceListing();
    if (!listed?.ok) return null;
    const entry = listed.workspaces.find((e) => e.workspaceId === workspaceId);
    return entry?.status === 'ok' ? entry.document : null;
  }

  /**
   * Why a workspace's tracker credential reference may not be used for its
   * tracker on this computer, or null (VERM-233 review, the VERM-248 binding
   * rules in shared/trackerIdentity.ts). Checked here, in the main process,
   * before a save and before any connection resolves the credential. The
   * workspaces come from the storage in use (the state database under
   * machine-local storage, never configuration articles). When they cannot be
   * read the binding is unknown, and the reference is not used.
   */
  async function trackerBindingRefusal(doc: WorkspaceDocument, previous: WorkspaceDocument['backend'] | null = null, cfg?: AppConfig): Promise<string | null> {
    // A workspace recovered from another computer is not used with any
    // credential until it is confirmed (VERM-259, D3): checked first, so no
    // credential is resolved for it and nothing reaches its tracker.
    const recovered = await recoveredWorkspaceRefusal(doc);
    if (recovered) return recovered;
    return credentialBindingRefusal(doc, previous, cfg);
  }

  /** Whether `doc`'s credential reference may be used for its tracker on this computer (VERM-233), or why not. */
  async function credentialBindingRefusal(doc: WorkspaceDocument, previous: WorkspaceDocument['backend'] | null = null, cfg?: AppConfig): Promise<string | null> {
    if (doc.backend.credentialRef === null) return null;
    const listed = await workspaceListing();
    if (!listed?.ok) {
      return `The workspaces on this computer could not be read, so the credential reference "${doc.backend.credentialRef}" could not be checked and is not used.`;
    }
    const workspaces = listed.workspaces.flatMap((e) => (e.status === 'ok' ? [e.document] : []));
    const legacy = await legacyTrackerIdentities(doc.backend.credentialRef, cfg ?? (await readConfig()));
    const r = checkTrackerCredentialBinding(doc, { workspaces, legacy, previous });
    return r.ok ? null : r.message;
  }

  /**
   * The trackers the legacy Settings credentials belong to on this computer
   * (VERM-233 review, A2). youtrack-1: the Settings YouTrack server, from this
   * computer's settings in every storage mode. jira-1: the Settings Jira site,
   * which is recorded only in the Jira overlay configuration article — read
   * under per-workspace storage, never under machine-local storage, where it
   * is therefore unknown. Unknown never authorizes: the reference is
   * unresolved. Legacy storage keeps jira-1 as it was (Kevin, A2).
   */
  async function legacyTrackerIdentities(ref: string | null, cfg: AppConfig): Promise<LegacyTrackerIdentities> {
    const youtrack = cfg.youtrackUrl || null;
    if (ref !== MIGRATED_JIRA_CREDENTIAL_REF) return { youtrack, jira: null };
    const mode = workspaceStorageMode();
    if (mode === 'legacy') return { youtrack, jira: null, jiraUnchecked: true };
    if (mode === 'machine-local') {
      return { youtrack, jira: null, jiraUnknownBecause: 'Under machine-local storage the Settings Jira site is not recorded on this computer.' };
    }
    try {
      const token = await loadYtToken(cfg);
      if (!cfg.youtrackUrl || !token) return { youtrack, jira: null, jiraUnknownBecause: 'The Settings YouTrack connection that holds the Jira profile is not available.' };
      const profile = await jiraProfile.getJiraProfile(cfg.youtrackUrl, token);
      return profile ? { youtrack, jira: profile.siteUrl } : { youtrack, jira: null, jiraUnknownBecause: 'No Settings Jira profile is recorded.' };
    } catch {
      return { youtrack, jira: null, jiraUnknownBecause: 'The Settings Jira profile could not be read.' };
    }
  }

  /** A workspace's own YouTrack connection, once its credential binding has been checked. */
  async function workspaceYouTrackConnection(doc: WorkspaceDocument | null, cfg: AppConfig): Promise<WorkspaceYouTrackConnection> {
    const refusal = doc && doc.backend.kind === 'youtrack' ? await trackerBindingRefusal(doc, null, cfg) : null;
    return resolveWorkspaceYouTrackConnection(doc, cfg, credentialSourceIO, IS_E2E, refusal);
  }

  async function activeWorkspaceContext(): Promise<ActiveWorkspaceContext> {
    const { choices, legacyHint, configuredServerUrl, listingOk } = await workspaceChoices();
    const stored = await readStoredActiveWorkspaceId();
    const r = resolveActiveWorkspace(choices, stored, legacyHint, listingOk);
    if (r.tentative) {
      // VERM-123: the evidence that would have explained the FLDW's lost
      // workspace. IDs only — no names, no credentials. Goes to stdout, which
      // the desktop session's journal keeps.
      console.warn(
        `[vermilian] active workspace unresolved: stored=${stored || '(none)'} ` +
          `listing=${listingOk ? 'ok' : 'failed'} listed=${choices.map((c) => c.id).join(',') || '(none)'} ` +
          `showing=${r.id || '(none)'} (${r.source}); re-checking`,
      );
    }
    return contextFor(choices, r.id, configuredServerUrl, r.tentative);
  }

  // ─── The active workspace's Anthropic credential (VERM-47) ─────────────────
  // shared/workspaceAi.ts has the rules. Resolution happens here, in the main
  // process; only the reference and availability ever reach the renderer.

  // Whether the reference has a source on this machine — without running or
  // reading it. Legacy storage keeps the Settings key's own check, unchanged.
  async function aiConfigured(storage: WorkspaceStorageMode, ref: CredentialRef | null, workspaceId: string): Promise<boolean> {
    if (ref === null) return false;
    const cfg = await readConfig();
    if (storage === 'legacy') {
      if (IS_E2E) return true;
      return hasSecretWithSources(FILES.claudeKey, cfg.claudeKeyCommand, cfg.claudeKeyFile);
    }
    const status = await credentialRefStatus(ref, cfg, credentialSourceIO, workspaceId);
    if (status.selected !== null) return true;
    return IS_E2E && e2eFakeAnthropicKeyAllowed(ref, 'no-source');
  }

  async function contextFor(
    choices: WorkspaceChoice[], id: string, configuredServerUrl: string, tentative = false,
  ): Promise<ActiveWorkspaceContext> {
    const storage = workspaceStorageMode();
    const ref = choices.find((c) => c.id === id)?.aiCredentialRef ?? null;
    return buildActiveContext(storage, choices, id, configuredServerUrl, await aiConfigured(storage, ref, id), tentative);
  }

  // One AI operation for the active workspace only (services/workspaceAiKey.ts).
  // The switch counter is read first, before anything else is decided; the
  // returned send() checks it again immediately before calling Anthropic.
  async function beginAi(requestedWorkspaceId: unknown): Promise<WorkspaceAiOperation> {
    const startGeneration = activeWorkspaceGeneration();
    const { choices, legacyHint } = await workspaceChoices();
    return beginWorkspaceAiOperation({
      startGeneration,
      currentGeneration: activeWorkspaceGeneration,
      storage: workspaceStorageMode(),
      activeId: resolveActiveWorkspaceId(choices, await readStoredActiveWorkspaceId(), legacyHint),
      choices,
      requestedWorkspaceId,
      cfg: await readConfig(),
      io: credentialSourceIO,
      loadLegacyKey: loadClaudeKey,
      e2e: IS_E2E,
    });
  }

  ipcMain.handle(IPC.getWorkspaceConfig, async (): Promise<VermilianConfig | null> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      // Read-only view of the per-workspace articles in the rail's shape.
      const listed = await workspaceListing();
      if (!listed?.ok) return null;
      const docs = listed.workspaces.flatMap((e) => (e.status === 'ok' ? [e.document] : []));
      if (docs.length === 0) return null;
      const workspaces = workspacesFromDocuments(docs);
      const activeWorkspaceId = resolveActiveWorkspaceId(workspaces, await readStoredActiveWorkspaceId(), '');
      return { version: 1, workspaces, activeWorkspaceId };
    }
    // The renderer sees this machine's own active workspace, not the value
    // the shared article carries (VERM-46).
    const legacy = await loadLegacyWorkspaceConfig();
    if (!legacy) return null;
    return {
      ...legacy,
      activeWorkspaceId: resolveActiveWorkspaceId(
        legacy.workspaces,
        await readStoredActiveWorkspaceId(),
        legacy.activeWorkspaceId,
      ),
    };
  });

  ipcMain.handle(IPC.getActiveWorkspace, (): Promise<ActiveWorkspaceContext> => activeWorkspaceContext());

  ipcMain.handle(
    IPC.setActiveWorkspace,
    async (_e, workspaceId: unknown): Promise<SetActiveWorkspaceResult> => {
      if (typeof workspaceId !== 'string' || workspaceId === '') {
        return { ok: false, message: 'No workspace was given.' };
      }
      const { choices, configuredServerUrl } = await workspaceChoices();
      if (!choices.some((c) => c.id === workspaceId)) {
        return { ok: false, message: 'That workspace no longer exists.' };
      }
      // Local only: the shared _vermilian-config article is not written.
      await writeStoredActiveWorkspaceId(workspaceId);
      return {
        ok: true,
        context: await contextFor(choices, workspaceId, configuredServerUrl),
      };
    },
  );

  ipcMain.handle(
    IPC.saveWorkspaceConfig,
    async (_e, config: VermilianConfig, base: VermilianConfig | null): Promise<{ ok: boolean; error?: string }> => {
      if (isDocumentStorage(workspaceStorageMode())) {
        // One merge-and-verify update per changed workspace article (VERM-53),
        // from the layout the edit was made from (VERM-151).
        const r = await savePerWorkspaceLayout(config, base);
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      }
      return saveLegacyWorkspaceConfig(config);
    },
  );

  // Legacy storage's save: the local file, then the shared Article (debounced).
  // Also the Markdown import's Apply (VERM-104).
  async function saveLegacyWorkspaceConfig(config: VermilianConfig): Promise<{ ok: boolean; error?: string }> {
    {
      const hold = e2eFirstLayoutSaveHoldMs();
      if (hold > 0 && !articleConfig.getWorkspaceConfig()) await new Promise((resolve) => setTimeout(resolve, hold));
      // With the cache unreadable and no shared layout, the layout being saved
      // was not made from the user's own: never store or share it (VERM-166).
      if (!articleConfig.getWorkspaceConfig() && (await layoutCacheDamaged())) {
        return { ok: false, error: 'The saved workspace layout cannot be read, so nothing was saved.' };
      }
      const cfg = await readConfig();
      const token = await loadYtToken(cfg);

      // Drop any project ids that no longer exist (e.g. left behind by a
      // YouTrack rebuild) before persisting anywhere. This is what actually
      // stops a stale config from being written back to the shared Article —
      // best-effort: if the live list can't be fetched (offline), save as-is
      // rather than block the write.
      let toSave = config;
      if (cfg.youtrackUrl && token) {
        try {
          const projects = await youtrackTracker(cfg.youtrackUrl, token).getProjects();
          toSave = pruneStaleProjectIds(config, new Set(projects.map((p) => p.id)));
        } catch {
          /* offline or request failed — save as-is */
        }
      }

      // Write local file immediately (fast, offline-safe).
      await writeWorkspaceConfig(toSave);
      // Update Article cache and schedule debounced remote write.
      if (!articleConfig.updateWorkspaceConfig(toSave)) return { ok: false, error: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE };
      if (cfg.youtrackUrl && token) articleConfig.scheduleSave(cfg.youtrackUrl, token);
      return { ok: true };
    }
  }

  ipcMain.handle(
    IPC.deleteWorkspace,
    async (_e, workspaceId: unknown, destinationId: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isDocumentStorage(workspaceStorageMode())) {
        return { ok: false, error: 'Workspaces are deleted this way only under per-workspace storage.' };
      }
      if (typeof workspaceId !== 'string' || workspaceId === '' || (destinationId !== null && typeof destinationId !== 'string')) {
        return { ok: false, error: 'No workspace was given.' };
      }
      if (workspaceStorageMode() === 'machine-local') {
        // A deletion is a coordinated operation (ADR-0015 D13); it arrives with them.
        return { ok: false, error: 'Deleting a workspace on this computer is not available in this build yet. Nothing was deleted.' };
      }
      return deletePerWorkspace(workspaceId, destinationId as string | null);
    },
  );

  ipcMain.handle(
    IPC.forceResyncWorkspaceConfig,
    async (): Promise<{ ok: boolean; error?: string }> => {
      if (isDocumentStorage(workspaceStorageMode())) {
        // Per-workspace articles are read fresh on every request; there is no
        // cached layout to discard, and _vermilian-config is not used (VERM-53).
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('config:article-synced');
        }
        return { ok: true };
      }
      const cfg = await readConfig();
      const token = await loadYtToken(cfg);
      if (!cfg.youtrackUrl || !token) {
        return { ok: false, error: 'YouTrack is not configured.' };
      }
      try {
        let wsConfig = await articleConfig.forceReload(cfg.youtrackUrl, token);
        if (!articleConfig.getCachedConfig()) {
          return { ok: false, error: 'The configuration article in YouTrack could not be read and verified. Nothing was changed.' };
        }
        if (wsConfig) {
          try {
            const projects = await youtrackTracker(cfg.youtrackUrl, token).getProjects();
            const pruned = pruneStaleProjectIds(wsConfig, new Set(projects.map((p) => p.id)));
            if (JSON.stringify(pruned) !== JSON.stringify(wsConfig)) {
              if (articleConfig.updateWorkspaceConfig(pruned)) articleConfig.scheduleSave(cfg.youtrackUrl, token);
            }
            wsConfig = pruned;
          } catch {
            /* best-effort prune — still return the freshly reloaded config */
          }
          await writeWorkspaceConfig(wsConfig);
        }
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('config:article-synced');
        }
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Resync failed.' };
      }
    },
  );

  // A caller that sends the tracker context (All tasks, VERM-204) gets a
  // missing connection as a failure, not an empty project; others keep [].
  ipcMain.handle(IPC.getIssues, (_e, args: GetIssuesArgs) =>
    trackerContext.guard(args.context, async (ensure) => {
      const cfg = await readConfig();
      const yt = await trackerConnection(cfg);
      ensure();
      if (!yt.ok) {
        if (yt.code === 'not-youtrack' && args.context === undefined) return [];
        throw youtrackUnavailable(yt);
      }
      return youtrackTracker(yt.url, yt.token).getIssues(args.projectShortName, args.includeResolved);
    }).catch((e: unknown) => {
      // The client throws a plain { status, message }, which Electron would turn
      // into "[object Object]": classify it and carry it across (VERM-203).
      throw trackerIpcError(e);
    }),
  );

  ipcMain.handle(IPC.searchIssues, async (_e, args: SearchIssuesArgs) => {
    const cfg = await readConfig();
    const yt = await trackerConnection(cfg);
    if (!yt.ok) {
      if (yt.code === 'not-youtrack') return [];
      throw youtrackUnavailable(yt);
    }
    return youtrackTracker(yt.url, yt.token).searchIssues(args.projectShortNames, args.query).catch((e: unknown) => {
      throw trackerIpcError(e);
    });
  });

  // Re-fetches and re-parses _vermilian-master-plan on every call — see
  // services/masterPlan.ts for why there is no persistent cache here.
  //
  // Legacy storage: the one global article, found by title, as before VERM-53.
  // Per-workspace storage (VERM-48): the named workspace's own article by ID
  // (the active one when none is named), read through that workspace's own
  // YouTrack connection and credential — never the global article, a title
  // search, or another workspace's connection.
  ipcMain.handle(IPC.getMasterPlan, async (_e, workspaceId?: unknown): Promise<MasterPlanState> => {
    const cfg = await readConfig();
    if (workspaceStorageMode() === 'legacy') {
      const token = await loadYtToken(cfg);
      return getMasterPlanState(cfg.youtrackUrl ?? '', token ?? '');
    }
    // Only the active workspace's plan, resolved here in the main process: a
    // caller-supplied ID for any other workspace is refused before YouTrack
    // is contacted, and a switch during the read discards it
    // (services/masterPlan.ts, getActiveWorkspaceMasterPlan).
    const startGeneration = activeWorkspaceGeneration();
    const activeId = (await activeWorkspaceContext()).workspaceId;
    return getActiveWorkspaceMasterPlan({
      requestedWorkspaceId: workspaceId,
      activeId,
      startGeneration,
      currentGeneration: activeWorkspaceGeneration,
      loadDoc: perWorkspaceDocument,
      connect: (doc) => workspaceYouTrackConnection(doc, cfg),
      fetchArticle: (url, token, id) => youtrack.getArticleById(url, token, id),
    });
  });

  ipcMain.handle(IPC.openExternalUrl, async (_e, url: string): Promise<void> => {
    // Validate URL before opening to prevent arbitrary protocol handlers
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle(IPC.quitApp, (): void => {
    app.quit();
  });

  ipcMain.handle(IPC.getIssueDetail, (_e, issueId: string, context?: unknown) =>
    trackerContext.guard(context, async (ensure) => {
      const cfg = await readConfig();
      const yt = await trackerConnection(cfg);
      ensure();
      if (!yt.ok) throw { reason: 'credential', message: yt.error };
      return youtrackTracker(yt.url, yt.token).getIssueDetail(issueId);
    }).catch((e: unknown) => {
      throw trackerIpcError(e);
    }),
  );

  ipcMain.handle(IPC.getTrackerContext, (): string => trackerContext.current());

  // Open in tracker (VERM-204): the ticket's page on the connection it is read
  // with, opened in the system browser. Nothing is read from or sent to the
  // tracker here.
  ipcMain.handle(IPC.openTrackerIssue, async (_e, args: unknown): Promise<{ ok: true } | { ok: false; error: string }> => {
    const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
    const key = typeof a.key === 'string' ? a.key : '';
    let url: string;
    if (a.tracker === 'jira') {
      if (!isJiraIssueKey(key)) return { ok: false, error: 'That is not a Jira issue key.' };
      const p = await workspaceJiraProvider(a.workspaceId);
      if (!p.ok) return { ok: false, error: p.message };
      url = jiraIssueUrl(p.doc.backend.kind === 'jira' ? p.doc.backend.siteUrl : '', key);
    } else {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(key)) return { ok: false, error: 'That is not a YouTrack issue ID.' };
      const yt = await trackerConnection(await readConfig());
      if (!yt.ok) return { ok: false, error: yt.error };
      url = youtrackIssueUrl(yt.url, key);
    }
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'The tracker has no web address.' };
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle(
    IPC.patchIssue,
    async (_e, args: PatchIssueArgs): Promise<{ ok: boolean; error?: string }> => {
      try {
        const cfg = await readConfig();
        const yt = await trackerConnection(cfg);
        if (!yt.ok) return { ok: false, error: yt.error };
        await youtrackTracker(yt.url, yt.token).patchIssue(args.issueId, args.field, args.value);
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Save failed' };
      }
    },
  );

  // Task creation (VERM-115): options and the create itself both go through
  // createTaskService on the active workspace's own connection, which
  // rechecks the workspace, the project and every value before sending.
  ipcMain.handle(
    IPC.createIssue,
    async (_e, args: CreateIssueArgs): Promise<CreateIssueResult> => {
      try {
        return await createTask.create(args);
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Create failed' };
      }
    },
  );

  ipcMain.handle(
    IPC.getCreateFieldOptions,
    async (_e, args: unknown): Promise<CreateFieldOptionsResult> => {
      try {
        return await createTask.getOptions(args);
      } catch (e) {
        const a = (args ?? {}) as Partial<CreateFieldOptionsArgs>;
        return { ok: false, workspaceId: a.workspaceId ?? '', projectId: a.projectId ?? '', error: (e as { message?: string }).message ?? 'Could not read the project fields.' };
      }
    },
  );

  // Select-field values for the boards, Priority Desk and detail dropdowns
  // (VERM-117), on the named workspace's own connection.
  ipcMain.handle(
    IPC.getProjectFieldValues,
    async (_e, args: unknown): Promise<ProjectFieldValuesResult> => {
      try {
        return await createTask.getFieldValues(args);
      } catch (e) {
        const a = (args ?? {}) as Partial<ProjectFieldValuesArgs>;
        return { ok: false, workspaceId: a.workspaceId ?? '', project: a.project ?? '', error: (e as { message?: string }).message ?? 'Could not read the project fields.' };
      }
    },
  );

  ipcMain.handle(
    IPC.deleteIssue,
    async (_e, issueId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const cfg = await readConfig();
        const yt = await trackerConnection(cfg);
        if (!yt.ok) return { ok: false, error: yt.error };
        await youtrackTracker(yt.url, yt.token).deleteIssue(issueId);
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Delete failed' };
      }
    },
  );

  ipcMain.handle(
    IPC.moveIssue,
    async (_e, args: MoveIssueArgs): Promise<{ ok: boolean; error?: string }> => {
      try {
        const cfg = await readConfig();
        const yt = await trackerConnection(cfg);
        if (!yt.ok) return { ok: false, error: yt.error };
        await youtrackTracker(yt.url, yt.token).moveIssue(args.issueId, args.targetProjectId);
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Move failed' };
      }
    },
  );

  // ─── Priority Desk "Ask for recommendation" (VERM-8) ─────────────────────
  // getRecommendation composes the bounded recommendation fetch with the
  // Claude call and never writes any field. postRecommendationAudit is the
  // only path that ever posts a comment for this feature, gated by
  // maybeBuildAuditComment (shared/recommendationAudit.ts) — it returns null
  // for anything but a 'ranked' result with a chosen action, so a
  // 'clarification' result can never reach youtrack.postComment from here.

  ipcMain.handle(
    IPC.getRecommendation,
    async (_e, args: GetRecommendationArgs): Promise<GetRecommendationResult> => {
      try {
        if (!args.issueIds.length) return { ok: false, error: 'No candidates to evaluate.' };
        const cfg = await readConfig();
        const yt = await trackerConnection(cfg);
        if (!yt.ok) return { ok: false, error: yt.error };
        const ai = await beginAi(args.workspaceId);
        if (!ai.ok) return { ok: false, error: ai.error };

        const issues = await youtrackTracker(yt.url, yt.token).getIssuesForRecommendation(args.issueIds);
        const sent = await ai.send((key) =>
          claude.getRecommendation(key, issues, args.candidateContext, args.outcome, cfg.modelForRecommendation),
        );
        if (!sent.ok) return { ok: false, error: sent.error };
        return { ok: true, result: sent.value };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Recommendation request failed.' };
      }
    },
  );

  ipcMain.handle(
    IPC.postRecommendationAudit,
    async (_e, args: PostRecommendationAuditArgs): Promise<PostRecommendationAuditResult> => {
      const comment = maybeBuildAuditComment(args.result, args.action);
      if (!comment || args.result.kind !== 'ranked') {
        return { ok: false, error: 'No ranked recommendation to audit.' };
      }
      try {
        const cfg = await readConfig();
        const yt = await trackerConnection(cfg);
        if (!yt.ok) return { ok: false, error: yt.error };
        const topIssueId = args.result.ranked[0].issueId;
        await youtrackTracker(yt.url, yt.token).postComment(topIssueId, comment);
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Failed to post audit comment.' };
      }
    },
  );

  // Priority Desk Daily Review (VERM-9, docs/requirements.md § Priority
  // Desk). Deterministic — no Claude call. Answers only "recently
  // completed", the one section the renderer's own board cache can't cover
  // (that cache excludes resolved issues); Now/Next/Then, blocked-focused,
  // and needs-attention are all derived client-side from that board cache
  // instead (renderer/features/daily-review/boardData.ts).
  ipcMain.handle(IPC.dailyReviewGet, async (_e, args: unknown): Promise<DailyReviewGetResult> => {
    // The workspace the renderer's view is for (VERM-114 review): refused
    // unless it is the active workspace when the read starts; otherwise read
    // that one and name it in the answer, even if the user switches away.
    const requested = (args as Partial<DailyReviewGetArgs> | null)?.workspaceId;
    const workspaceId = typeof requested === 'string' ? requested : '';
    try {
      const cfg = await readConfig();
      // Read exactly as a stand-up reads (VERM-114): under per-workspace
      // storage the workspace's own connection for discovery and the issue
      // read, never the Settings connection; legacy keeps the shared one.
      return await getWorkspaceDailyReview(
        {
          ...workspaceReportSource(cfg),
          // Checked once, before the workspace's credential is resolved.
          activeWorkspaceId: async () => (await activeWorkspaceContext()).workspaceId ?? '',
          cutoffMs: Date.now() - DAILY_REVIEW_COMPLETED_WINDOW_HOURS * 60 * 60 * 1000,
        },
        workspaceId,
      );
    } catch (e) {
      const err = e as { message?: string };
      return { ok: false, workspaceId, error: err.message ?? 'Daily Review failed to load.' };
    }
  });

  // e2e-only test hook — wired directly to the fake module (never through
  // api/client.ts, which has no such export on the real client) so specs can
  // assert what was actually posted and when, without giving production code
  // any way to read comments back out. Never registered outside the e2e
  // harness.
  if (IS_E2E) {
    ipcMain.handle('e2e:getPostedComments', (): Array<{ issueId: string; text: string }> =>
      fakeYouTrackForE2E.getPostedComments(),
    );
    ipcMain.handle('e2e:getPostedWorklogs', () => fakeYouTrackForE2E.getPostedWorklogsForTests());
    ipcMain.handle('e2e:getWorkspaceArticles', () => fakeYouTrackForE2E.getWorkspaceArticlesForTests());
    ipcMain.handle('e2e:writeWorkspaceArticle', (_e, articleId: string, content: string): boolean =>
      fakeYouTrackForE2E.writeWorkspaceArticleForTests(articleId, content),
    );
    ipcMain.handle('e2e:getMigrationSources', () => fakeYouTrackForE2E.getMigrationSourcesForTests());
    ipcMain.handle('e2e:failConfigWrites', (_e, n: number) => fakeYouTrackForE2E.failConfigWritesForTests(n));
    ipcMain.handle('e2e:failWorkspaceWrites', (_e, n: number) => fakeYouTrackForE2E.failWorkspaceWritesForTests(n));
    ipcMain.handle('e2e:hideWorkspaceFromListing', (_e, workspaceId: string, ms: number) =>
      fakeYouTrackForE2E.hideWorkspaceFromListingForTests(workspaceId, ms));
    // VERM-106: the processes and desktop calls the main process made (no command text), and the
    // ticket reads the fake accepted with the shell-command credential's token.
    // Compiled out of a release package (__VERMILIAN_E2E_BUILD__ is false there).
    if (__VERMILIAN_E2E_BUILD__) {
      ipcMain.handle('e2e:getProcessLaunches', () => e2eProcessLaunches());
      // VERM-227: rename a fake field (same prototype), or add a same-name decoy field.
      ipcMain.handle('e2e:renameField', (_e, field: string, newName: string | null) => fakeYouTrackForE2E.renameFakeFieldForTests(field, newName));
      ipcMain.handle('e2e:affectedHostDecoy', (_e, value: string | null) => fakeYouTrackForE2E.setAffectedHostDecoyForTests(value));
      ipcMain.handle('e2e:getRequiredTokenReads', () => fakeYouTrackForE2E.requiredTokenReadsForTests());
      // VERM-246: configuration-article reads that reached the fake YouTrack.
      ipcMain.handle('e2e:getConfigArticleReads', () => fakeYouTrackForE2E.configArticleReadsForTests());
      ipcMain.handle('e2e:getContowerCalls', () => contowerCalls);
      // VERM-204: how many ticket writes reached the fake YouTrack.
      ipcMain.handle('e2e:getIssueWrites', () => fakeYouTrackForE2E.issueWritesForTests());
      ipcMain.handle('e2e:getTicketReads', () => ticketReadsForTests());
      ipcMain.handle('e2e:heldTicketReads', () => heldTicketReadsForTests());
      ipcMain.handle('e2e:releaseTicketReads', () => releaseTicketReadsForTests());
      ipcMain.handle('e2e:setTicketFaults', (_e, map: unknown) => setTicketFaultsForTests(map as Record<string, TicketFault> | null));
    }
    ipcMain.handle('e2e:renameProject', (_e, shortName: string, name: string): boolean => fakeYouTrackForE2E.renameProjectForTests(shortName, name));
    ipcMain.handle('e2e:setUnreadableIssues', (_e, keys: string[]) => fakeYouTrackForE2E.setUnreadableIssuesForTests(Array.isArray(keys) ? keys : []));
    ipcMain.handle('e2e:writeConfigArticle', (_e, content: string): boolean => fakeYouTrackForE2E.writeConfigArticleForTests(content));
    // The fake Jira (VERM-39): change its issues as an edit in Jira would,
    // read which calls were made, and hold searches back to test a poll in
    // flight.
    ipcMain.handle('e2e:jiraChange', (_e, change: fakeJiraForE2E.FakeJiraChange): boolean =>
      fakeJiraForE2E.applyChangeForTests(change),
    );
    ipcMain.handle('e2e:jiraCalls', () => fakeJiraForE2E.getCallsForTests());
    ipcMain.handle('e2e:jiraSearchDelay', (_e, ms: number) => fakeJiraForE2E.setSearchDelayForTests(ms));
    ipcMain.handle('e2e:jiraGetIssueDelay', (_e, ms: number) => fakeJiraForE2E.setGetIssueDelayForTests(ms));
    // Which credential reference each fake Claude call used (VERM-47).
    ipcMain.handle('e2e:claudeCalls', () => fakeClaudeForE2E.getCallsForTests());
    // The fake YouTrack (VERM-48): stand-up project queries, a stand-up hold,
    // and master-plan articles by readable ID (content, or a refusal status).
    // Task creation (VERM-115): create requests that reached the fake, a
    // one-shot server refusal, and a held or failing project field read.
    ipcMain.handle('e2e:fieldMetadataRequests', () => fakeYouTrackForE2E.getFieldMetadataRequestsForTests());
    ipcMain.handle('e2e:claudeExtractDelay', (_e, ms: number) => fakeClaudeForE2E.setExtractDelayForTests(ms));
    ipcMain.handle('e2e:createRequests', () => fakeYouTrackForE2E.getCreateRequestsForTests());
    ipcMain.handle('e2e:nextCreateError', (_e, message: string | null) => fakeYouTrackForE2E.setNextCreateErrorForTests(message));
    ipcMain.handle('e2e:fieldMetadataDelay', (_e, ms: number, project?: string) => fakeYouTrackForE2E.setFieldMetadataDelayForTests(ms, project));
    ipcMain.handle('e2e:failFieldMetadata', (_e, n: number, project?: string) => fakeYouTrackForE2E.failFieldMetadataForTests(n, project));
    ipcMain.handle('e2e:holdFieldMetadata', (_e, project: string) => fakeYouTrackForE2E.holdFieldMetadataForTests(project));
    ipcMain.handle('e2e:releaseFieldMetadata', () => fakeYouTrackForE2E.releaseFieldMetadataForTests());
    ipcMain.handle('e2e:getPatchRequests', () => fakeYouTrackForE2E.getPatchRequestsForTests());
    ipcMain.handle('e2e:setProjectField', (_e, project: string, field: string, values: string[] | null) => fakeYouTrackForE2E.setFakeProjectFieldForTests(project, field, values));
    ipcMain.handle('e2e:standupQueries', () => fakeYouTrackForE2E.getStandupQueriesForTests());
    ipcMain.handle('e2e:standupCredentialRefs', () => fakeYouTrackForE2E.getStandupCredentialRefsForTests());
    ipcMain.handle('e2e:articleFetches', () => fakeYouTrackForE2E.getArticleFetchesForTests());
    ipcMain.handle('e2e:articleDelay', (_e, ms: number) => fakeYouTrackForE2E.setArticleDelayForTests(ms));
    ipcMain.handle('e2e:standupDelay', (_e, ms: number, project?: string) => fakeYouTrackForE2E.setStandupDelayForTests(ms, project));
    ipcMain.handle('e2e:setArticle', (_e, articleId: string, value: { content: string } | { status: number }) =>
      fakeYouTrackForE2E.setArticleForTests(articleId, value),
    );
  }

  // ─── Per-workspace configuration articles (VERM-43) ─────────────────────────
  // Each handler reads and writes in one main-process operation
  // (services/workspaceArticles.ts); no source handle ever crosses IPC.

  const NOT_CONFIGURED_WS: WorkspaceDiscoveryFailure = {
    ok: false,
    reason: 'not-configured',
    message: 'Connect YouTrack first — workspace configuration is stored there.',
  };

  async function workspaceArticleClient() {
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    return cfg.youtrackUrl && token ? youtrackWorkspaceArticleClient(cfg.youtrackUrl, token) : null;
  }

  // Every workspace listing read (VERM-246): on a machine-local computer the
  // state database, and never an article; otherwise the per-workspace articles.
  function localWorkspaceList(): (() => Promise<WorkspaceRead[]>) | null {
    const refused = localDataRefusal();
    if (refused) return () => Promise.reject(new Error(refused));
    const store = stateStore;
    return store ? () => new WorkspaceStore(store).list() : null;
  }

  const sessionWorkspaces = new SessionWorkspaces();

  async function workspaceListing(): Promise<ListWorkspaceArticlesResult> {
    if (workspaceStorageMode() === 'machine-local') return listLocalWorkspaces(localWorkspaceList());
    const { youtrackUrl } = await readConfig();
    const client = await workspaceArticleClient();
    if (!client) return NOT_CONFIGURED_WS;
    const listed = await workspaceArticles.listWorkspaceArticles(client);
    // Kept in memory for a Runway export while the articles cannot be read (VERM-279); used for nothing else.
    if (listed.ok) {
      sessionWorkspaces.remember(
        youtrackUrl,
        listed.workspaces.flatMap((e) => (e.status === 'ok' ? [{ id: e.workspaceId, name: e.document.name, backend: backendContextOf(e.document) }] : [])),
      );
    }
    return listed;
  }

  async function workspaceEntry(workspaceId: string): Promise<ReadWorkspaceArticleResult> {
    if (workspaceStorageMode() === 'machine-local') return readLocalWorkspace(localWorkspaceList(), workspaceId);
    const client = await workspaceArticleClient();
    return client ? workspaceArticles.readWorkspaceArticle(client, workspaceId) : NOT_CONFIGURED_WS;
  }

  ipcMain.handle(IPC.listWorkspaceArticles, (): Promise<ListWorkspaceArticlesResult> => workspaceListing());

  ipcMain.handle(
    IPC.readWorkspaceArticle,
    async (_e, workspaceId: unknown): Promise<ReadWorkspaceArticleResult> => {
      if (typeof workspaceId !== 'string') {
        return { ok: false, reason: 'not-found', message: 'No workspace ID was given.' };
      }
      return workspaceEntry(workspaceId);
    },
  );

  /** A new workspace in the state database (VERM-247): validated, lock-checked, `ready`. */
  async function createLocalWorkspace(doc: WorkspaceDocument): Promise<SaveWorkspaceArticleResult> {
    const errors = validateWorkspaceDocument(doc);
    if (errors.length > 0) return { ok: false, reason: 'invalid-edit', errors, message: errors[0].message };
    const store = stateStore;
    if (!store) return { ok: false, reason: 'write-failed', message: NO_LOCAL_STORE };
    try {
      const revision = await localBindingChecked({ workspaces: [doc.workspaceId] }, (check) => new WorkspaceStore(store).create(doc, { check }));
      return { ok: true, document: doc, articleId: '', updated: revision, created: true, unchanged: false };
    } catch (e) {
      if (e instanceof WorkspaceCheckRefusedError) return bindingRefused(e.message);
      return { ok: false, reason: 'write-failed', message: (e as Error).message ?? 'The workspace could not be created.' };
    }
  }

  /** A write refused at the write boundary because of its tracker credential binding. */
  function bindingRefused(message: string): SaveWorkspaceArticleResult {
    return { ok: false, reason: 'invalid-edit', errors: [{ path: 'backend.credentialRef', code: 'invalid', message }], message };
  }

  /**
   * A machine-local write in the application write gate with its tracker
   * credential binding check (VERM-233 review, A1), run by the state database
   * inside the write's own transaction against every workspace stored at that
   * moment, the merged document and the editor's own. The legacy identities
   * come from this computer's settings, never from a configuration article,
   * and are read inside the gate turn: every Settings save takes its turn in
   * the same gate, so none can land between that read and the transaction
   * (final A1 correction, Settings identity freshness).
   */
  function localBindingChecked<T>(scope: WriteScope, write: (check: WorkspaceWriteCheck) => T | Promise<T>): Promise<T> {
    // Under machine-local storage the Jira identity is never read (unknown), so
    // asking for jira-1's identities reads nothing but this computer's settings.
    return withFreshBindingCheck(applicationWriteGate, scope, async () => legacyTrackerIdentities(MIGRATED_JIRA_CREDENTIAL_REF, await readConfig()), write);
  }

  /**
   * The same check for a per-workspace write (VERM-233 review, A1), run inside
   * the serialized write queue on the merged document just before the article
   * is written, against the workspaces as the articles hold them then.
   *
   * That serialization is application-local: it orders this application's own
   * article writes, and is not a distributed transaction. Another computer
   * (or another copy of Vermilian) writing the same articles is not ordered by
   * it; such a write is caught only by the merge's last look before the
   * unconditional write (workspaceArticles.ts), and a write landing after that
   * look is not. Credentials are still checked again before every connection
   * (trackerBindingRefusal), so a binding written elsewhere is never used
   * against another tracker.
   */
  async function articleBindingRefusal(edit: { stored: WorkspaceDocument | null; merged: WorkspaceDocument; edited: WorkspaceDocument }): Promise<string | null> {
    // A write that leaves the reference and the tracker as stored reads nothing more.
    if (!trackerBindingChanged(edit.stored, edit.merged)) return null;
    const listed = await workspaceListing();
    if (!listed?.ok) {
      return edit.merged.backend.credentialRef === null
        ? null
        : `The workspaces could not be read, so the credential reference "${edit.merged.backend.credentialRef}" could not be checked. Nothing was saved.`;
    }
    const all = listed.workspaces.flatMap((e) => (e.status === 'ok' ? [e.document] : []));
    const legacy = await legacyTrackerIdentities(edit.merged.backend.credentialRef, await readConfig());
    return trackerBindingWriteRefusal(edit, all, legacy);
  }

  ipcMain.handle(
    IPC.createWorkspaceArticle,
    async (_e, doc: WorkspaceDocument): Promise<SaveWorkspaceArticleResult> => {
      if (workspaceStorageMode() === 'machine-local') return createLocalWorkspace(doc);
      return queued(async () => {
        const guard = await storageGuard('per-workspace');
        if (!guard.allowed) return { ok: false, reason: 'write-failed', message: guard.message };
        const client = await workspaceArticleClient();
        return client ? workspaceArticles.createWorkspaceArticle(client, doc, articleBindingRefusal) : NOT_CONFIGURED_WS;
      });
    },
  );

  ipcMain.handle(
    IPC.updateWorkspaceArticle,
    async (_e, base: WorkspaceDocument, edited: WorkspaceDocument): Promise<SaveWorkspaceArticleResult> => {
      // An update always has a base; only a create may merge without one.
      if (typeof base !== 'object' || base === null) {
        return {
          ok: false,
          reason: 'invalid-edit',
          errors: [{ path: '', code: 'invalid', message: 'An update needs the document it was edited from.' }],
          message: 'An update needs the document it was edited from.',
        };
      }
      // A change of backend never silently discards what the workspace holds
      // for the old one (VERM-33).
      const problem = typeof edited === 'object' && edited !== null && base.backend && edited.backend ? backendChangeProblem(base, edited) : null;
      if (problem) {
        return {
          ok: false,
          reason: 'invalid-edit',
          errors: [{ path: 'backend.kind', code: 'invalid', message: problem }],
          message: problem,
        };
      }
      // A reference that belongs to another tracker or service is refused at
      // the write boundary itself, on the merged document (VERM-233 review, A1):
      // inside the state database's transaction (localWorkspaceEdit) or the
      // serialized article write queue (articleBindingRefusal).
      // A changed tracker connection or credential reference is a credential
      // change (VERM-204): reads in flight under the old one are discarded.
      const connectionChanged = typeof edited === 'object' && edited !== null && JSON.stringify(base.backend) !== JSON.stringify(edited.backend);
      if (workspaceStorageMode() === 'machine-local') {
        const editErrors = validateWorkspaceDocument(edited);
        if (editErrors.length > 0) return { ok: false, reason: 'invalid-edit', errors: editErrors, message: editErrors[0].message };
        const local = async (): Promise<SaveWorkspaceArticleResult> => {
          const r = await localWorkspaceEdit([edited.workspaceId], () => [{ base, edited }]);
          if (!r.ok) {
            if (r.code === 'check') return bindingRefused(r.error);
            return r.code === 'not-found' ? { ok: false, reason: 'not-found', message: r.error } : { ok: false, reason: 'write-failed', message: r.error };
          }
          return { ok: true, document: edited, articleId: '', updated: r.revisions[edited.workspaceId] ?? 0, created: false, unchanged: r.unchanged };
        };
        return connectionChanged ? changingCredentials(local) : local();
      }
      const guard = await storageGuard('per-workspace');
      if (!guard.allowed) return { ok: false, reason: 'write-failed', message: guard.message };
      const client = await workspaceArticleClient();
      if (!client) return NOT_CONFIGURED_WS;
      const write = () => queued(() => workspaceArticles.updateWorkspaceArticle(client, base, edited, articleBindingRefusal));
      return connectionChanged ? changingCredentials(write) : write();
    },
  );

  // ─── Jira workspaces (VERM-33, VERM-34) ──────────────────────────────────────
  // One read-only Jira provider per workspace, bound to the workspace's own
  // connection, credential reference and per-project settings. It is kept
  // while those stay the same, so the credential is resolved and the token
  // probed once rather than on every board refresh, and dropped on any
  // failure so a revoked token or changed source is picked up on the next
  // call. The token never leaves the main process.
  // Tickets lapse when the active workspace is written (VERM-248 review).
  const jiraProviders = createJiraProviderCache<JiraProvider>({ generation: activeWorkspaceGeneration });

  // A credential changed in Settings (VERM-204): every cached Jira provider is
  // dropped, so the next read resolves the credential again, and the tracker
  // context moves on, so reads in flight under the old credential are
  // discarded and the renderer stops showing what was cached under it. Called
  // after the write, whether or not it succeeded. A credential replaced outside
  // Vermilian (a rewritten file, a rotated vault item) is seen on the next read,
  // because every read resolves it again (VERM-248, workspaceJiraProvider).
  function credentialsChanged(): void {
    jiraProviders.clear();
    trackerContext.invalidate();
  }
  async function changingCredentials<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } finally {
      credentialsChanged();
    }
  }

  // `given`: the workspace's document as already read by the caller, so the
  // provider is built from exactly those settings (the import match, VERM-104).
  async function workspaceJiraProvider(
    workspaceId: unknown,
    given?: WorkspaceDocument,
  ): Promise<{ ok: true; provider: JiraProvider; doc: WorkspaceDocument } | WorkspaceJiraFailure> {
    const fail = (message: string, reason: WorkspaceJiraFailure['reason'] = 'error', credentialRef: string | null = null): WorkspaceJiraFailure =>
      ({ ok: false, message, reason, credentialRef });
    if (typeof workspaceId !== 'string' || workspaceId === '') return fail('No workspace ID was given.');
    let doc: WorkspaceDocument;
    if (given && given.workspaceId === workspaceId) {
      doc = given;
    } else {
      const read = await workspaceEntry(workspaceId);
      if (!read.ok) return fail(read.message);
      if (read.entry.status !== 'ok') return fail(read.entry.message);
      doc = read.entry.document;
    }
    if (doc.backend.kind !== 'jira') return fail(`"${doc.name}" is not a Jira workspace.`);
    const { siteUrl, email, cloudId, credentialRef } = doc.backend;
    const connection = jiraConnectionOf(doc);
    // The credential is resolved before every acquire, as YouTrack's is
    // (VERM-248, ADR-0015 D14): a token replaced behind the same reference,
    // in Settings or outside Vermilian (a rewritten file, a changed command
    // output, a rotated vault item), is seen on the next read. Only the token
    // probe is cached with the provider.
    // A reference that belongs to another tracker or service on this computer
    // is never resolved for this site (VERM-233 review).
    const refused = await trackerBindingRefusal(doc);
    if (refused) return fail(refused, 'error', credentialRef);
    // The ticket is taken before resolution starts (VERM-248 review), so a
    // resolution overtaken by a newer one, a Settings credential change or an
    // active-workspace write can neither install, replace nor drop a provider.
    const ticket = jiraProviders.begin(workspaceId);
    const r = await resolveWorkspaceCredential({ workspaceId, credentialRef }, await readConfig(), credentialSourceIO);
    // Revalidated after resolution, before any use: the workspace must still
    // exist with the same tracker, account, credential reference and project
    // settings, or what was resolved belongs to an obsolete connection.
    const now = await workspaceEntry(workspaceId);
    const still = now.ok && now.entry.status === 'ok' ? now.entry.document : null;
    if (!still || still.backend.kind !== 'jira' || jiraConnectionOf(still) !== connection) {
      return classifyJiraFailure({ ...SUPERSEDED }, SUPERSEDED.message, credentialRef);
    }
    // A provider another (newer) resolution installed is usable here only for
    // this same connection; joining it observes that provider's own credential.
    const sameConnection = (key: string) => (JSON.parse(key) as unknown[])[0] === connection;
    const observe = (built: string) => trackerContext.observe(`jira:${workspaceId}`, [connection, built]);
    let token: string;
    if (r.ok) {
      token = r.value;
    } else if (IS_E2E && e2eFakeJiraTokenAllowed(r)) {
      // e2e: resolution runs as on a real host, and a configured source
      // that fails stops it. Only a reference with nothing configured gets
      // the fake's token, or its rejected one to simulate a revoked token
      // (VERMILIAN_E2E_JIRA_401, VERM-40).
      token = process.env.VERMILIAN_E2E_JIRA_401 === '1' ? FAKE_JIRA_BAD_TOKEN : 'e2e-jira-token';
    } else {
      // Nothing read under the credential that used to resolve stays in use
      // or on screen: its provider is dropped and the context moves on. An
      // obsolete failure drops nothing and moves nothing: overtaken by a newer
      // resolution, it uses that one's provider if there is one for this
      // connection, or reports its failure to its own caller only; expired by
      // a Settings change or a switch, it is superseded (the renderer asks again).
      const failure = classifyJiraFailure({ message: r.message, reason: 'credential' }, r.message, credentialRef);
      const settled = jiraProviders.settleFailure(ticket);
      if (settled === 'expired') return classifyJiraFailure({ ...SUPERSEDED }, SUPERSEDED.message, credentialRef);
      if (settled === 'overtaken') {
        const joined = jiraProviders.joinCurrent(ticket, sameConnection, observe);
        if (!joined) return failure;
        try {
          return { ok: true, provider: await joined, doc };
        } catch (e) {
          return classifyJiraFailure(e, 'Jira could not be reached.', credentialRef);
        }
      }
      trackerContext.observe(`jira:${workspaceId}`, [connection, 'unavailable', r.message]);
      return failure;
    }
    // The fingerprint is a hash kept in this process only; the key and the
    // context material carry it, never the token, and neither crosses IPC.
    const credential = credentialMaterial(token);
    const key = JSON.stringify([connection, credential]);
    // The context material is the connection and the fingerprint the provider
    // was built with, so a provider rebuilt with a different credential moves
    // the context on and what was read under the old one is discarded
    // (VERM-204; observe, above).
    const build = async () => {
      const base = await jira.jiraApiBase({ siteUrl, email, cloudId }, token);
      return { provider: createJiraProvider(jira, { base, email, token }, doc.jiraProjects ?? {}), credential };
    };
    try {
      // Race-safe (services/jiraProviderCache.ts): a build overtaken by a
      // credential change is never used, observed or re-cached (VERM-204).
      return { ok: true, provider: await jiraProviders.acquire(ticket, key, build, observe, sameConnection), doc };
    } catch (e) {
      return classifyJiraFailure(e, 'Jira could not be reached.', credentialRef);
    }
  }

  // Everything about a Jira workspace's connection but the credential value:
  // site, account, cloud, credential reference and per-project settings.
  function jiraConnectionOf(doc: WorkspaceDocument): string {
    if (doc.backend.kind !== 'jira') return '';
    const { siteUrl, email, cloudId, credentialRef } = doc.backend;
    return JSON.stringify([siteUrl, email, cloudId, credentialRef, doc.jiraProjects ?? {}]);
  }

  function classifyJiraFailure(e: unknown, fallback: string, credentialRef: string | null): WorkspaceJiraFailure {
    const message = (e as { message?: string } | null)?.message ?? fallback;
    const reason = (e as { reason?: unknown } | null)?.reason === 'credential' ? 'credential' : isJiraUnauthorized(e) ? 'unauthorized' : 'error';
    return { ok: false, message, reason, credentialRef, failure: classifyTicketReadError(e) };
  }

  // A failed request drops the provider it was made on, only while that is
  // still the cached one: a request on an obsolete provider never removes a
  // newer one (VERM-204).
  function jiraFailure(workspaceId: unknown, p: { doc: WorkspaceDocument; provider: JiraProvider }, e: unknown, fallback: string): WorkspaceJiraFailure {
    if (typeof workspaceId === 'string') jiraProviders.dropIfCurrent(workspaceId, p.provider);
    return classifyJiraFailure(e, fallback, p.doc.backend.credentialRef ?? null);
  }

  // A refusal by Vermilian itself, not by Jira.
  const refused = (message: string, doc: WorkspaceDocument): WorkspaceJiraFailure =>
    ({ ok: false, message, reason: 'error', credentialRef: doc.backend.credentialRef ?? null });

  // Which of the workspace's own sources a request names: a chosen board
  // (boardId) or a chosen project (projectKey). Anything else is refused, so
  // a renderer cannot read a project or board just by naming it (VERM-59).
  function workspaceSource(
    doc: WorkspaceDocument,
    a: Record<string, unknown>,
  ): { kind: 'board'; boardId: number; label: string } | { kind: 'project'; projectKey: string; label: string } | WorkspaceJiraFailure {
    if (a.boardId !== undefined) {
      const boardId = a.boardId;
      const board = (doc.jiraBoards ?? []).find((b) => b.id === boardId);
      if (!board) return refused(`That board is not one of this workspace's Jira boards.`, doc);
      return { kind: 'board', boardId: board.id, label: board.name };
    }
    const projectKey = typeof a.projectKey === 'string' ? a.projectKey : '';
    if (!workspaceProjectIds(doc).includes(projectKey)) {
      return refused(`${projectKey || 'That project'} is not one of this workspace's Jira projects.`, doc);
    }
    return { kind: 'project', projectKey, label: projectKey };
  }

  // Which single tickets the workspace may read (VERM-59, VERM-83): in one of
  // its projects, on its own Runway, or on one of its boards — checked in that
  // order by providers/jiraAdmission.ts, where it is unit-tested. Boards are
  // asked through the workspace's own provider, and the Runway lookup sees
  // this workspace's rows only.
  function workspaceAdmission(provider: JiraProvider, doc: WorkspaceDocument): JiraAdmissionScope {
    return {
      projectKeys: workspaceProjectIds(doc),
      boardIds: workspaceBoardIds(doc),
      isOnBoard: (id, key) => provider.isOnBoard(id, key),
      isOnRunway: jiraRunwayLookup(openRunwayItemStore, doc.workspaceId),
    };
  }

  // Each Jira project's priority scheme order (VERM-93), for the Jira All
  // tasks board's Tracker priority sort, through the workspace's own provider.
  // Only the workspace's own projects and the projects of its Runway's Jira
  // tickets — the projects whose tickets the board can show — are read; any
  // other key is refused (left out), so a renderer cannot read the scheme of
  // a project just by naming it. The rules live in services/priorityOrders.ts.
  const jiraPriorityOrders = createPriorityOrders({
    async connection(workspaceId) {
      const p = await workspaceJiraProvider(workspaceId);
      if (!p.ok) return { ok: false, error: p.message };
      const allowed = new Set([
        ...workspaceProjectIds(p.doc),
        ...openRunwayItemStore()
          .list(p.doc.workspaceId)
          .filter((item) => item.kind === 'issue' && item.itemId.startsWith('jira:'))
          .map((item) => jiraProjectKeyOf(item.itemId.slice('jira:'.length))),
      ]);
      return {
        ok: true,
        async read(projectKey) {
          if (!allowed.has(projectKey)) throw new Error(`${projectKey} is not readable from this workspace.`);
          return p.provider.getPriorityValues(projectKey);
        },
      };
    },
  });
  ipcMain.handle(IPC.jiraPriorityOrders, (_e, args) => jiraPriorityOrders(args));

  ipcMain.handle(
    IPC.listWorkspaceJiraProjects,
    async (_e, workspaceId: unknown): Promise<ListWorkspaceJiraProjectsResult> => {
      const p = await workspaceJiraProvider(workspaceId);
      if (!p.ok) return p;
      try {
        return { ok: true, projects: await p.provider.getProjects() };
      } catch (e) {
        return jiraFailure(workspaceId, p, e, 'The Jira projects could not be listed.');
      }
    },
  );

  // A status that cannot be read only shortens the filter's list: the board
  // keeps working from the statuses its issues carry (VERM-67).
  ipcMain.handle(
    IPC.listWorkspaceJiraStatuses,
    async (_e, workspaceId: unknown): Promise<ListWorkspaceJiraStatusesResult> => {
      const p = await workspaceJiraProvider(workspaceId);
      if (!p.ok) return p;
      const projectKeys = workspaceProjectIds(p.doc);
      const reads = await Promise.allSettled(projectKeys.map((key) => p.provider.getStatuses(key)));
      const statuses = [...new Set(reads.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])))];
      const boardsOnly = projectKeys.length === 0 && workspaceBoardIds(p.doc).length > 0;
      return { ok: true, statuses, incomplete: boardsOnly || reads.some((r) => r.status === 'rejected') };
    },
  );

  ipcMain.handle(
    IPC.listWorkspaceJiraBoards,
    async (_e, workspaceId: unknown): Promise<ListWorkspaceJiraBoardsResult> => {
      const p = await workspaceJiraProvider(workspaceId);
      if (!p.ok) return p;
      try {
        return { ok: true, boards: await p.provider.getBoards() };
      } catch (e) {
        return jiraFailure(workspaceId, p, e, 'The Jira boards could not be listed. A scoped token needs read:board-scope:jira-software.');
      }
    },
  );

  ipcMain.handle(
    IPC.getWorkspaceJiraIssues,
    async (_e, args: unknown): Promise<GetWorkspaceJiraIssuesResult> => {
      const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
      const p = await workspaceJiraProvider(a.workspaceId);
      if (!p.ok) return p;
      // Only the workspace's own projects and boards: a renderer cannot read
      // any project the user can browse just by naming it.
      const source = workspaceSource(p.doc, a);
      if ('ok' in source) return source;
      if (source.kind === 'board') {
        try {
          const { issues, truncated } = await p.provider.getBoardIssues(source.boardId, a.includeResolved === true);
          // Each project the board's issues come from, for priority order.
          const projects = [...new Set(issues.map((i) => jiraProjectKeyOf(i.idReadable)))];
          const orders = await Promise.all(projects.map((k) => p.provider.getPriorityValues(k).catch(() => [] as string[])));
          return {
            ok: true, issues, priorities: [], truncated,
            prioritiesByProject: Object.fromEntries(projects.map((k, i) => [k, orders[i]])),
          };
        } catch (e) {
          return jiraFailure(a.workspaceId, p, e, `The issues of board "${source.label}" could not be loaded.`);
        }
      }
      const projectKey = source.projectKey;
      try {
        const [issues, priorities] = await Promise.all([
          p.provider.getIssues(projectKey, a.includeResolved === true),
          p.provider.getPriorityValues(projectKey).catch(() => [] as string[]),
        ]);
        return { ok: true, issues, priorities };
      } catch (e) {
        return jiraFailure(a.workspaceId, p, e, `The issues of ${projectKey} could not be loaded.`);
      }
    },
  );

  // The board's incremental poll (VERM-39): read-only, and limited to the
  // workspace's own projects exactly as the full read above is.
  ipcMain.handle(
    IPC.getWorkspaceJiraRecentlyUpdated,
    async (_e, args: unknown): Promise<GetWorkspaceJiraRecentlyUpdatedResult> => {
      const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
      const p = await workspaceJiraProvider(a.workspaceId);
      if (!p.ok) return p;
      const source = workspaceSource(p.doc, a);
      if ('ok' in source) return source;
      try {
        const issues = source.kind === 'board'
          ? await p.provider.getBoardRecentlyUpdatedIssues(source.boardId)
          : await p.provider.getRecentlyUpdatedIssues(source.projectKey);
        return { ok: true, issues };
      } catch (e) {
        return jiraFailure(a.workspaceId, p, e, `The recent changes in ${source.label} could not be loaded.`);
      }
    },
  );

  // Under the tracker context the renderer keyed it by (VERM-204): a read from
  // an earlier context is refused, and one the context changed under is discarded.
  ipcMain.handle(IPC.getWorkspaceJiraIssueDetail, (_e, args: unknown) =>
    trackerContext.guard(contextOf(args), (ensure) => getWorkspaceJiraIssueDetail(args, ensure)).catch((e: unknown) => {
      throw trackerIpcError(e);
    }),
  );
  const getWorkspaceJiraIssueDetail =
    async (args: unknown, ensure: () => void = () => {}): Promise<GetWorkspaceJiraIssueDetailResult> => {
      const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
      const issueKey = typeof a.issueKey === 'string' ? a.issueKey : '';
      if (!isJiraIssueKey(issueKey)) return { ok: false, message: 'That is not a Jira issue key.', reason: 'error', credentialRef: null };
      const p = await workspaceJiraProvider(a.workspaceId);
      ensure();
      if (!p.ok) return p;
      // Only issues the workspace admits — its projects, its Runway, its
      // boards — rechecked under the key Jira answers with if the issue moved.
      try {
        const read = await readAdmittedJiraIssue(
          workspaceAdmission(p.provider, p.doc),
          issueKey,
          (key) => Promise.all([p.provider.getIssueDetail(key), p.provider.getIssueContent(key)]),
          ([issue]) => issue.idReadable,
        );
        if (!read.ok) return refused(read.message, p.doc);
        const [issue, content] = read.value;
        const siteUrl = p.doc.backend.kind === 'jira' ? p.doc.backend.siteUrl : '';
        return { ok: true, issue, issueUrl: jiraIssueUrl(siteUrl, issue.idReadable), content };
      } catch (e) {
        return jiraFailure(a.workspaceId, p, e, `${issueKey} could not be loaded.`);
      }
    };

  // Board search (VERM-61): read-only, through the workspace's own provider.
  // Text search covers the workspace's projects and boards; an exact key is
  // returned only when the workspace admits it, which includes a ticket on its
  // own Runway (VERM-83). There is no fallback to another credential.
  ipcMain.handle(IPC.searchWorkspaceJiraIssues, (_e, args: unknown) =>
    trackerContext.guard(contextOf(args), (ensure) => searchWorkspaceJiraIssues(args, ensure)).catch((e: unknown) => {
      throw trackerIpcError(e);
    }),
  );
  const searchWorkspaceJiraIssues =
    async (args: unknown, ensure: () => void = () => {}): Promise<SearchWorkspaceJiraIssuesResult> => {
      const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
      const query = typeof a.query === 'string' ? a.query.slice(0, 500) : '';
      const p = await workspaceJiraProvider(a.workspaceId);
      ensure();
      if (!p.ok) return p;
      try {
        const { projectKeys, boardIds, isOnRunway } = workspaceAdmission(p.provider, p.doc);
        const scope = { projectKeys, boardIds, isOnRunway };
        const found = await p.provider.searchWorkspace(scope, query);
        return { ok: true, issues: found.issues, keyLookup: found.keyLookup };
      } catch (e) {
        return jiraFailure(a.workspaceId, p, e, 'The Jira search failed.');
      }
    };

  ipcMain.handle(
    IPC.getWorkspaceJiraMyAccountId,
    async (_e, workspaceId: unknown): Promise<GetWorkspaceJiraMyAccountIdResult> => {
      const p = await workspaceJiraProvider(workspaceId);
      if (!p.ok) return p;
      try {
        return { ok: true, accountId: await p.provider.getMyAccountId() };
      } catch (e) {
        return jiraFailure(workspaceId, p, e, 'The Jira account could not be read.');
      }
    },
  );

  // ─── Migration preview (VERM-44) ────────────────────────────────────────────
  // A dry run only. Migration itself runs inside activation (VERM-53, below);
  // there is no standalone apply. The backend server of every migrated
  // workspace is the configuration YouTrack in main settings.

  function migrationOptions(raw: unknown): WorkspaceMigrationOptions {
    const name = typeof raw === 'object' && raw !== null ? (raw as WorkspaceMigrationOptions).jiraWorkspaceName : undefined;
    return typeof name === 'string' ? { jiraWorkspaceName: name } : {};
  }

  ipcMain.handle(IPC.planWorkspaceMigration, async (_e, options: unknown): Promise<WorkspaceMigrationResult> => {
    if (workspaceStorageMode() === 'machine-local') return { ok: false, reason: 'not-configured', message: 'Workspaces on this computer are already stored on this computer; there is nothing to plan.' };
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (!cfg.youtrackUrl || !token) return NOT_CONFIGURED_WS;
    return workspaceMigration.planWorkspaceMigration(youtrackWorkspaceMigrationClient(cfg.youtrackUrl, token), cfg.youtrackUrl, migrationOptions(options));
  });

  // ─── Per-workspace storage: activation, guard, return (VERM-53) ─────────────
  // The marker and configuration articles always go through the Settings
  // connection. Activation and the return to legacy storage require an
  // explicit `confirmed: true` from Settings; neither ever runs on its own.

  async function storageClient(): Promise<StorageActivationClient | null> {
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    return cfg.youtrackUrl && token ? youtrackStorageActivationClient(cfg.youtrackUrl, token) : null;
  }

  // Every configuration write is authorized against a fresh read of the
  // marker; no cached marker ever authorizes a write (VERM-53 review).
  async function storageGuard(mode: WorkspaceStorageMode): Promise<StorageGuard> {
    return authorizeConfigWrite(mode, readLocalStorageState(), await storageClient());
  }

  articleConfig.setWriteGuard(() => storageGuard('legacy'));

  function activationDeps(client: StorageActivationClient, serverUrl: string): ActivationDeps {
    return {
      client,
      serverUrl,
      local: { read: async () => readLocalStorageState(), write: writeLocalStorageState },
      backup: { write: writeActivationBackup, read: readActivationBackup },
      async checkCredential(workspaceId, credentialRef) {
        const r = await checkWorkspaceCredential({ workspaceId, credentialRef }, await readConfig(), credentialSourceIO);
        // e2e: only a reference with nothing configured gets the fake's
        // stand-in; a configured source that fails still fails.
        if (!r.ok && IS_E2E && e2eFakeCredentialAllowed(credentialRef, r.reason)) return { ok: true, credentialRef, source: 'command' };
        return r;
      },
      now: () => new Date(),
      newGeneration: () => randomUUID(),
    };
  }

  // ─── Move workspaces to this computer: preflight, source, preview (VERM-251) ───

  /** Credential status for one workspace (D5), from its reference, binding and source. Never a secret. */
  async function moveCredentialStatus(doc: WorkspaceDocument, docs: WorkspaceDocument[], cfg: AppConfig, deps: ActivationDeps): Promise<MigrationCredentialStatus> {
    const ref = doc.backend.credentialRef;
    if (ref === null) return { state: 'unresolved', credentialRef: null, message: 'No credential reference is selected for this workspace.' };
    const binding = checkTrackerCredentialBinding(doc, { workspaces: docs, legacy: await legacyTrackerIdentities(ref, cfg), previous: null });
    if (!binding.ok) return { state: 'unresolved', credentialRef: ref, message: binding.message };
    const r = await deps.checkCredential(doc.workspaceId, ref);
    if (r.ok) return { state: 'resolved', credentialRef: ref };
    if (r.reason === 'openbao-forbidden') return { state: 'permission-denied', credentialRef: ref, message: r.message };
    if (r.reason === 'openbao-unreachable' || r.reason === 'openbao-sealed') return { state: 'unavailable', credentialRef: ref, message: r.message };
    return { state: 'unresolved', credentialRef: ref, message: r.message };
  }

  ipcMain.handle(IPC.previewWorkspaceMove, async (): Promise<WorkspaceMovePreviewResult> => {
    const dataDir = app.getPath('userData');
    const client = await storageClient();
    const cfg = await readConfig();
    // Preflight and the source are taken in one turn of the write gate, so no
    // local write lands between the checks, the article read and the copies.
    const captured = await applicationWriteGate.run(async (): Promise<{ ok: false; refusals: PreflightRefusal[] } | { ok: true; dir: string; manifest: MigrationSourceManifest }> => {
      const local = readLocalStorageState();
      const status = stateStore?.status();
      const refusals = migrationPreflight({
        local: { mode: local.state.mode, corrupt: local.corrupt },
        timerBlockers: timerWorklogBlockers(dataDir, 'moving workspaces'),
        journal: !status ? { state: 'closed', detail: 'The state database is not open.' } : status.state === 'ready' ? { state: 'ready' } : { state: status.state, detail: status.detail },
        unfinished: stateStore ? stateStore.unfinishedState() : { state: 'unknown', reason: 'The state database is not open.' },
        youtrackConfigured: client !== null,
      });
      if (refusals.length || !client || !stateStore || local.state.mode === 'machine-local') return { ok: false, refusals };
      const mode = local.state.mode;
      const read = await readSourceArticles(client, mode);
      if (!read.ok) return { ok: false, refusals: [{ code: 'youtrack-unreadable', message: read.message }] };
      const stored = await readStoredActiveWorkspaceId();
      const r = captureMigrationSource({
        dataDir,
        installationId: stateStore.installationId ?? 'unknown',
        storageMode: mode,
        serverUrl: cfg.youtrackUrl,
        activeWorkspaceId: stored || null,
        articles: read.articles,
        now: new Date(),
      });
      return r.ok ? r : { ok: false, refusals: [{ code: 'backup-failed', message: r.message }] };
    }, 'all');
    if (!captured.ok) return captured;

    // Everything below reads the verified source, never the live files.
    const { dir, manifest } = captured;
    const articles = readArticles(dir) ?? [];
    const found = await discoverSourceWorkspaces(manifest.storageMode, articles, manifest.serverUrl);
    if (!found.ok) return { ok: false, refusals: [{ code: 'youtrack-unreadable', message: found.message }] };
    const docs = found.workspaces.flatMap((w) => (w.document ? [w.document] : []));
    const notes = [...found.notes];
    // Never stored on this computer: the workspace Vermilian shows is the active one.
    const active = moveActiveWorkspaceId(manifest, articles, docs);
    const activeWorkspaceId = active.id;
    if (active.note) notes.push(active.note);
    const deps = activationDeps(client!, cfg.youtrackUrl);
    const credentials: Record<string, MigrationCredentialStatus> = {};
    for (const d of docs) credentials[d.workspaceId] = await moveCredentialStatus(d, docs, cfg, deps);
    const preview = buildMigrationPreview({
      sourceId: manifest.sourceId,
      createdAt: manifest.createdAt,
      storageMode: manifest.storageMode,
      activeWorkspaceId,
      workspaces: found.workspaces,
      local: localDataByWorkspace(dir, manifest, WORKSPACE_KEYED),
      credentials,
      notes,
    });
    return { ok: true, preview };
  });

  ipcMain.handle(IPC.applyWorkspaceMove, async (_e, request: MigrationApplyRequest): Promise<MigrationApplyResult> => {
    const dataDir = app.getPath('userData');
    if (!request || typeof request.sourceId !== 'string' || !Array.isArray(request.selected) || request.selected.some((s) => typeof s !== 'string')) {
      return { ok: false, message: 'The request names no migration source and selection. Nothing was changed.' };
    }
    const dir = migrationSourceDir(dataDir, request.sourceId);
    if (!dir) return { ok: false, message: 'That is not a migration source. Nothing was changed.' };
    // Startup's check of an interrupted move comes first.
    await moveStartupChecked;
    await moveStartup?.catch(() => undefined);
    const wm = moveService();
    if (!wm || !stateStore) return { ok: false, message: 'The state database is not ready, so workspaces cannot be moved. Nothing was changed.' };
    const store = stateStore;
    const result = await applicationWriteGate.exclusive(async (): Promise<MigrationApplyResult> => {
      // Preflight again, now, in the same turn as the move.
      const local = readLocalStorageState();
      const status = store.status();
      const refusals = migrationPreflight({
        local: { mode: local.state.mode, corrupt: local.corrupt },
        timerBlockers: timerWorklogBlockers(dataDir, 'moving workspaces'),
        journal: status.state === 'ready' ? { state: 'ready' } : { state: status.state, detail: status.detail },
        unfinished: store.unfinishedState(),
        // The move reads nothing from YouTrack: it applies the saved source.
        youtrackConfigured: true,
      });
      if (refusals.length > 0) return { ok: false, refusals, message: refusals.map((r) => r.message).join(' ') };
      const loaded = await loadMoveSource(dir);
      if (!loaded.ok) return { ok: false, message: loaded.message };
      const { view } = loaded;
      if (view.manifest.installationId !== store.installationId) return { ok: false, message: 'That migration source was made by another installation. Nothing was changed.' };
      const changed = liveFileChanges(dataDir, view.manifest);
      if (changed.length > 0) {
        return { ok: false, message: `${changed.join(' and ')} changed since the preview was made. Preview again, then move. Nothing was changed.` };
      }
      // The preview's rules, again, from the source alone.
      const docs = view.workspaces.flatMap((w) => (w.document ? [w.document] : []));
      const active = moveActiveWorkspaceId(view.manifest, view.articles, docs);
      const preview = buildMigrationPreview({
        sourceId: view.manifest.sourceId,
        createdAt: view.manifest.createdAt,
        storageMode: view.manifest.storageMode,
        activeWorkspaceId: active.id,
        workspaces: view.workspaces,
        local: localDataByWorkspace(view.dir, view.manifest, WORKSPACE_KEYED),
        credentials: {},
        notes: [],
      });
      const selection = resolveMigrationSelection(preview, request.selected);
      if (!selection.ok) return { ok: false, message: `${selection.message} Nothing was changed.` };
      const activeRow = preview.rows.find((r) => r.active);
      if (!activeRow) return { ok: false, message: 'The migration source has no active workspace. Nothing was changed.' };
      const operationId = randomUUID();
      const r = await wm.apply(view, selection.selection, activeRow.workspaceId, operationId);
      if (!r.ok) return r;
      const c = r.counts;
      return {
        ok: true,
        operationId,
        counts: c,
        message: `Moved to this computer: ${c.selected} selected, ${c.preserved} not selected (preserved, importable later), ${c.quarantined} invalid (quarantined).`,
      };
    });
    resetLocalStorageStateCache();
    notifyStorageChanged();
    return result;
  });

  ipcMain.handle(IPC.getWorkspaceMoveRecovery, async (): Promise<MigrationRecoveryStatus> => {
    await moveStartupChecked;
    const startup = await (moveStartup ?? Promise.resolve<MigrationRecoveryStatus>({ state: 'none' })).catch(
      (e: unknown): MigrationRecoveryStatus => ({ state: 'unavailable', message: (e as Error).message }),
    );
    const wm = moveService();
    if (!wm) return startup.state === 'unavailable' ? startup : { state: 'unavailable', message: 'The state database is not open.' };
    const now = await applicationWriteGate.exclusive(() => wm.status());
    // A move finished at startup is reported for this run of the app.
    return now.state === 'none' && startup.state === 'finished' ? startup : now;
  });

  ipcMain.handle(IPC.decideWorkspaceMoveRecovery, async (_e, operationId: string, action: MigrationRecoveryAction): Promise<MigrationRecoveryResult> => {
    await moveStartupChecked;
    const wm = moveService();
    const unavailable: MigrationRecoveryStatus = { state: 'unavailable', message: 'The state database is not open.' };
    if (!wm) return { ok: false, message: 'The state database is not open.', status: unavailable };
    if (typeof operationId !== 'string' || !['complete', 'discard', 'leave'].includes(action)) {
      return { ok: false, message: 'That is not a recovery choice.', status: await applicationWriteGate.exclusive(() => wm.status()) };
    }
    const r = await applicationWriteGate.exclusive(() => wm.decide(operationId, action));
    resetLocalStorageStateCache();
    notifyStorageChanged();
    return r;
  });

  function notifyStorageChanged(): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('config:article-synced');
    }
  }

  ipcMain.handle(IPC.getStorageStatus, async (): Promise<StorageStatusView> => {
    const local = readLocalStorageState();
    // Machine-local: answered from this computer alone; the marker is never read (VERM-246).
    // A refused machine-local file (a newer or unreadable minimum build, R1) stays machine-local.
    if (local.state.mode === 'machine-local') {
      return {
        mode: 'machine-local', generation: null, localCorrupt: local.corrupt, backupFile: null,
        marker: 'none', markerGeneration: null, activatedAt: null,
        guard: local.corrupt ? storageWriteGuard(local.state, { status: 'none' }, true) : MACHINE_LOCAL_GUARD,
        legacyChangedSinceActivation: null, sharedMembership: false,
      };
    }
    const client = await storageClient();
    const status = client
      ? await storageStatus({ client, local: { read: async () => local, write: writeLocalStorageState } })
      : null;
    const marker = status?.marker ?? { status: 'error' as const, message: 'YouTrack is not configured.' };
    return {
      mode: local.state.mode,
      generation: local.state.generation,
      localCorrupt: local.corrupt,
      backupFile: local.state.backupFile,
      marker: marker.status === 'ok' ? marker.marker.state : marker.status === 'none' ? 'none' : 'unverified',
      markerGeneration: marker.status === 'ok' ? marker.marker.generation : null,
      activatedAt: marker.status === 'ok' ? marker.marker.activatedAt : null,
      guard: status?.guard ?? { allowed: false, reason: 'not-configured', message: 'Connect YouTrack first — configuration is stored there.' },
      legacyChangedSinceActivation: status?.legacyChangedSinceActivation ?? null,
      sharedMembership: status ? sharedMembershipOn(status.marker) : false,
    };
  });

  ipcMain.handle(IPC.activateWorkspaceStorage, async (_e, raw: unknown): Promise<ActivationResult> => {
    const args = (typeof raw === 'object' && raw !== null ? raw : {}) as { confirmed?: unknown; jiraWorkspaceName?: unknown };
    const cfg = await readConfig();
    const client = await storageClient();
    if (!client) return { ok: false, reason: 'source-unreadable', message: NOT_CONFIGURED_WS.message };
    if (args.confirmed !== true) return { ok: false, reason: 'not-confirmed', message: 'Activation was not confirmed; nothing was done.' };
    if (articleConfig.isFrozenForActivation()) {
      return { ok: false, reason: 'legacy-save-unresolved', message: 'An activation is already running on this computer.' };
    }
    // Hard gate (VERM-53 review): no edit to _vermilian-config may be unsaved
    // or land while activation runs. Edits are paused first; any unsaved one
    // must be written and verified, or activation does not start.
    const token = (await loadYtToken(cfg)) ?? '';
    articleConfig.freezeForActivation();
    try {
      const settled = await articleConfig.settleForActivation(cfg.youtrackUrl, token);
      if (!settled.ok) return { ok: false, reason: 'legacy-save-unresolved', message: settled.message };
      const r = await activateWorkspaceStorage(activationDeps(client, cfg.youtrackUrl), {
        confirmed: true,
        ...migrationOptions(args),
      });
      if (r.ok) notifyStorageChanged();
      return r;
    } finally {
      articleConfig.unfreezeAfterActivation(cfg.youtrackUrl, token);
    }
  });

  ipcMain.handle(IPC.returnToLegacyStorage, async (_e, raw: unknown): Promise<RollbackResult> => {
    const args = (typeof raw === 'object' && raw !== null ? raw : {}) as { confirmed?: unknown };
    const cfg = await readConfig();
    const client = await storageClient();
    if (!client) return { ok: false, reason: 'marker-unverified', message: NOT_CONFIGURED_WS.message };
    const r = await returnToLegacyStorage(activationDeps(client, cfg.youtrackUrl), { confirmed: args.confirmed === true });
    if (r.ok) {
      // Reload the legacy article fresh: this machine reads it again now.
      const token = await loadYtToken(cfg);
      if (token) await articleConfig.forceReload(cfg.youtrackUrl, token).catch(() => undefined);
      notifyStorageChanged();
    }
    return r;
  });

  // Shared project membership on or off (VERM-134): the marker's schema, after a
  // verified backup. Queued with the configuration writes, so no layout save
  // is planned under one schema and written under the other.
  async function setSharedMembership(raw: unknown, on: boolean): Promise<SharedMembershipResult> {
    const args = (typeof raw === 'object' && raw !== null ? raw : {}) as { confirmed?: unknown };
    const cfg = await readConfig();
    const client = await storageClient();
    if (!client) return { ok: false, reason: 'marker-unverified', message: NOT_CONFIGURED_WS.message };
    const run = on ? enableSharedMembership : disableSharedMembership;
    const r = await queued(() => run(activationDeps(client, cfg.youtrackUrl), { confirmed: args.confirmed === true }));
    if (r.ok) notifyStorageChanged();
    return r;
  }
  ipcMain.handle(IPC.enableSharedMembership, (_e, raw: unknown) => setSharedMembership(raw, true));
  ipcMain.handle(IPC.disableSharedMembership, (_e, raw: unknown) => setSharedMembership(raw, false));

  // ─── Per-workspace configuration writes (VERM-53, decision 3) ───────────────
  // Workspaces, folders, projects, board settings and dismissals go to the
  // workspace's own article through the merge-and-verify write
  // (services/workspaceArticles.ts), after the storage guard.

  type WorkspaceWrite = { ok: true } | { ok: false; error: string };

  // One at a time on this computer (VERM-151): two saves started together would
  // otherwise read the same article and race each other.
  let writeQueue: Promise<unknown> = Promise.resolve();
  function queued<T>(run: () => Promise<T>): Promise<T> {
    const next = writeQueue.then(run, run);
    writeQueue = next.catch(() => undefined);
    return next;
  }

  // `guard` is the authorization this write was allowed under: it says, from
  // the same fresh marker read, whether shared membership is on (VERM-134).
  function guardedWorkspaceWrite(
    run: (client: WorkspaceArticleClient, guard: StorageGuard) => Promise<WorkspaceWrite>,
  ): Promise<WorkspaceWrite> {
    return queued(() => guardedWorkspaceWriteNow(run));
  }

  async function guardedWorkspaceWriteNow(
    run: (client: WorkspaceArticleClient, guard: StorageGuard) => Promise<WorkspaceWrite>,
  ): Promise<WorkspaceWrite> {
    const guard = await storageGuard('per-workspace');
    if (!guard.allowed) return { ok: false, error: guard.message };
    const client = await workspaceArticleClient();
    if (!client) return { ok: false, error: NOT_CONFIGURED_WS.message };
    return run(client, guard);
  }

  // ─── Machine-local workspace writes (VERM-247, ADR-0015 D6) ─────────────────
  // Through the application write gate, each one an atomic transaction of the
  // state database: lock-checked inside it, merged into what the store holds
  // now and written with its revision incremented. No article is written.

  const NO_LOCAL_STORE = 'The state database is not open, so workspaces on this computer cannot be saved. Nothing was saved.';

  async function localWorkspaceEdit(
    ids: string[],
    plan: (current: ReadonlyMap<string, WorkspaceDocument>) => LocalWorkspaceEdit[] | string,
  ): Promise<LocalEditResult> {
    const store = stateStore;
    if (!store) return { ok: false, code: 'unavailable', error: NO_LOCAL_STORE };
    try {
      // Every local workspace write checks its tracker credential binding in
      // its own transaction (VERM-233 review, A1); a write that leaves the
      // reference and the tracker as they are passes untouched.
      return await localBindingChecked({ workspaces: ids }, (check) => new WorkspaceStore(store).editWorkspaces(ids, plan, check));
    } catch (e) {
      if (e instanceof WorkspaceWriteRefusedError) return { ok: false, code: 'refused', error: e.message };
      return { ok: false, code: 'unavailable', error: `The workspace could not be saved: ${(e as Error).message ?? 'unknown error'}` };
    }
  }

  /** Apply `edit` to the active workspace's article. */
  async function editActiveWorkspace(
    edit: (doc: WorkspaceDocument) => WorkspaceDocument | string | { base: WorkspaceDocument; edited: WorkspaceDocument },
    // The workspace the edit was made in, when the caller knows it (VERM-134):
    // a switch between the edit and this write then cannot send it to another
    // workspace that holds the same project.
    workspaceId?: unknown,
  ): Promise<WorkspaceWrite> {
    if (workspaceStorageMode() === 'machine-local') {
      const activeId = typeof workspaceId === 'string' && workspaceId ? workspaceId : (await activeWorkspaceContext()).workspaceId;
      if (!activeId) return { ok: false, error: NO_WORKSPACE_MESSAGE };
      const r = await localWorkspaceEdit([activeId], (current) => {
        const doc = current.get(activeId);
        if (!doc) return `Workspace ${activeId} is not on this computer. Nothing was saved.`;
        const result = edit(doc);
        if (typeof result === 'string') return result;
        return ['edited' in result ? result : { base: doc, edited: result }];
      });
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }
    return guardedWorkspaceWrite(async (client) => {
      const activeId = typeof workspaceId === 'string' && workspaceId ? workspaceId : (await activeWorkspaceContext()).workspaceId;
      if (!activeId) return { ok: false, error: NO_WORKSPACE_MESSAGE };
      const read = await workspaceArticles.readWorkspaceArticle(client, activeId);
      if (!read.ok) return { ok: false, error: read.message };
      if (read.entry.status !== 'ok') return { ok: false, error: read.entry.message };
      const result = edit(read.entry.document);
      if (typeof result === 'string') return { ok: false, error: result };
      const { base, edited } = 'edited' in result ? result : { base: read.entry.document, edited: result };
      const saved = await workspaceArticles.updateWorkspaceArticle(client, base, edited, articleBindingRefusal);
      return saved.ok ? { ok: true } : { ok: false, error: saved.message };
    });
  }

  /** The rail's layout (VermilianConfig) written as one article per workspace. */
  async function savePerWorkspaceLayout(config: VermilianConfig, base: VermilianConfig | null): Promise<WorkspaceWrite> {
    if (!Array.isArray(base?.workspaces)) return { ok: false, error: 'The change did not say which layout it was made from. Nothing was saved.' };
    const from = base;
    if (workspaceStorageMode() === 'machine-local') {
      const listed = await workspaceListing();
      if (!listed.ok) return { ok: false, error: listed.message };
      const existing = new Map(listed.workspaces.map((e) => [e.workspaceId, e]));
      // Membership is non-exclusive on a machine-local computer (ADR-0015 D4).
      const plan = planLayoutWrites(config, from, existing, { sharedMembership: true });
      if (!plan.ok) return { ok: false, error: plan.error };
      if (plan.writes.length === 0) return { ok: true };
      // Every workspace the layout changes, in one transaction: all or nothing.
      const r = await localWorkspaceEdit(plan.writes.map((w) => w.edited.workspaceId), () => plan.writes);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }
    return guardedWorkspaceWrite(async (client, guard) => {
      const listed = await workspaceArticles.listWorkspaceArticles(client);
      if (!listed.ok) return { ok: false, error: listed.message };
      const existing = new Map(listed.workspaces.map((e) => [e.workspaceId, e]));
      const plan = planLayoutWrites(config, from, existing, { sharedMembership: guard.sharedMembership === true });
      if (!plan.ok) return { ok: false, error: plan.error };
      let written = 0;
      for (const w of plan.writes) {
        const r = await workspaceArticles.updateWorkspaceArticle(client, w.base, w.edited, articleBindingRefusal);
        if (!r.ok) {
          const partly = written > 0 ? ` Part of this change was already saved (${written} of ${plan.writes.length} workspaces); check the workspaces before trying again.` : '';
          return { ok: false, error: r.message + partly };
        }
        written += 1;
      }
      return { ok: true };
    });
  }

  /** Move the projects first, so a failed delete can never lose them (VERM-72). */
  async function deletePerWorkspace(workspaceId: string, destinationId: string | null): Promise<WorkspaceWrite> {
    return guardedWorkspaceWrite(async (client) => {
      const listed = await workspaceArticles.listWorkspaceArticles(client);
      if (!listed.ok) return { ok: false, error: listed.message };
      const existing = new Map(listed.workspaces.map((e) => [e.workspaceId, e]));
      const plan = planWorkspaceDelete(workspaceId, destinationId, existing, `folder-${Date.now()}`);
      if (!plan.ok) return { ok: false, error: plan.error };
      if (plan.destinationWrite) {
        const { base, edited } = plan.destinationWrite;
        const moved = await workspaceArticles.updateWorkspaceArticle(client, base, edited, articleBindingRefusal);
        if (!moved.ok) return { ok: false, error: moved.message };
      }
      const deleted = await workspaceArticles.deleteWorkspaceArticle(client, workspaceId, plan.expectedUpdated);
      return deleted.ok ? { ok: true } : { ok: false, error: deleted.message };
    });
  }

  // ─── Per-reference credentials (VERM-45) ────────────────────────────────────
  // Configuration, status and saving. The check resolves in this process and
  // returns only which source worked, or the failure — never the value.

  ipcMain.handle(IPC.listCredentialRefs, async (): Promise<CredentialRefStatus[]> => {
    const cfg = await readConfig();
    const refs = new Set<string>([
      ...Object.keys(LEGACY_CREDENTIAL_REFS),
      ...Object.keys(cfg.credentialSources),
      ...(await listCredentialRefBlobs()),
    ]);
    return Promise.all([...refs].sort().map((ref) => credentialRefStatus(ref, cfg, credentialSourceIO)));
  });

  ipcMain.handle(
    IPC.setCredentialRefSources,
    async (_e, ref: unknown, sources: unknown): Promise<CredentialRefWriteResult> => {
      if (!isCredentialRef(ref)) return { ok: false, reason: 'invalid-reference' };
      if (isLegacyCredentialRef(ref)) return { ok: false, reason: 'legacy-reference' };
      const s = (typeof sources === 'object' && sources !== null ? sources : {}) as Record<string, unknown>;
      const command = typeof s.command === 'string' ? s.command.trim() : '';
      const file = typeof s.file === 'string' ? s.file.trim() : '';
      try {
        await changingCredentials(() => writeConfig((cfg) => {
          const next = { ...cfg.credentialSources };
          if (command || file) next[ref] = { command, file };
          else delete next[ref];
          return { credentialSources: next };
        }));
        return { ok: true };
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
    },
  );

  ipcMain.handle(IPC.saveCredentialRefSecret, (_e, ref: unknown, value: unknown) =>
    changingCredentials(() => saveCredentialRefSecret(String(ref), typeof value === 'string' ? value : '')),
  );

  ipcMain.handle(IPC.clearCredentialRefSecret, (_e, ref: unknown) => changingCredentials(() => clearCredentialRefSecret(String(ref))));

  ipcMain.handle(IPC.getCredentialRefStatus, async (_e, ref: unknown): Promise<CredentialRefStatusResult> => {
    if (!isCredentialRef(ref)) return { ok: false, message: 'That is not a valid credential reference.' };
    try {
      const workspaceId = isDocumentStorage(workspaceStorageMode()) ? (await activeWorkspaceContext()).workspaceId : '';
      return { ok: true, status: await credentialRefStatus(ref, await readConfig(), credentialSourceIO, workspaceId) };
    } catch {
      return { ok: false, message: 'The credential configuration could not be read.' };
    }
  });

  ipcMain.handle(
    IPC.checkWorkspaceCredential,
    async (_e, workspaceId: unknown, ref: unknown): Promise<WorkspaceCredentialCheck> => {
      return checkWorkspaceCredential(
        { workspaceId: String(workspaceId ?? ''), credentialRef: ref === null ? null : String(ref ?? '') },
        await readConfig(),
        credentialSourceIO,
      );
    },
  );

  // ─── OpenBao credential backend (VERM-64) ───────────────────────────────────
  // The renderer names a scope kind only; which workspace is meant is decided
  // here, so a renderer can never reach another workspace's configuration.

  async function openBaoTarget(scope: unknown): Promise<{
    scopeId: string;
    label: string;
    refs: CredentialRef[];
    settings: boolean;
  } | null> {
    if (scope === 'settings') {
      return {
        scopeId: SETTINGS_SCOPE_ID,
        label: 'The YouTrack, Claude and Jira credentials in Settings. Vermilian loads your workspaces with these.',
        refs: Object.keys(LEGACY_CREDENTIAL_REFS),
        settings: true,
      };
    }
    if (scope !== 'workspace' || !isDocumentStorage(workspaceStorageMode())) return null;
    const doc = await perWorkspaceDocument((await activeWorkspaceContext()).workspaceId);
    if (!doc) return null;
    const refs = [doc.backend.credentialRef, aiCredentialRefOf('per-workspace', doc)]
      .filter((r): r is CredentialRef => typeof r === 'string');
    return { scopeId: doc.workspaceId, label: `Workspace: ${doc.name}`, refs: [...new Set(refs)], settings: false };
  }

  const NO_OPENBAO_TARGET: OpenBaoWriteResult = {
    ok: false,
    message: 'This scope is not available. Workspace credentials need per-workspace storage and an active workspace.',
  };

  async function originalSourceOf(ref: CredentialRef, cfg: AppConfig): Promise<OpenBaoReferenceState['original']> {
    const blobPresent = await credentialSourceIO.blobPresent(blobFilenameFor(ref), isLegacyCredentialRef(ref));
    const source = selectSource(sourcesFor(ref, cfg), blobPresent);
    return source === 'openbao' ? null : source;
  }

  async function setOpenBaoBindings(
    scopeId: string,
    change: (current: OpenBaoScopeConfig['credentials']) => OpenBaoScopeConfig['credentials'],
  ): Promise<boolean> {
    try {
      const saved = await writeConfig((cfg) => {
        const scope = cfg.openbaoScopes[scopeId];
        if (!scope) return null;
        return { openbaoScopes: { ...cfg.openbaoScopes, [scopeId]: { ...scope, credentials: change(scope.credentials) } } };
      });
      return saved !== null;
    } catch {
      return false;
    }
  }

  ipcMain.handle(IPC.openbaoGetState, async (_e, scope: unknown): Promise<OpenBaoScopeState> => {
    const kind: OpenBaoScope = scope === 'workspace' ? 'workspace' : 'settings';
    const target = await openBaoTarget(kind);
    if (!target) {
      return { scope: kind, available: false, label: NO_OPENBAO_TARGET.message, connection: null, references: [] };
    }
    const cfg = await readConfig();
    const stored = cfg.openbaoScopes[target.scopeId];
    const references = await Promise.all(target.refs.map(async (ref): Promise<OpenBaoReferenceState> => ({
      credentialRef: ref,
      active: Boolean(stored?.credentials[ref]),
      binding: stored?.credentials[ref] ?? defaultOpenBaoBinding(ref),
      original: await originalSourceOf(ref, cfg),
    })));
    let connection: OpenBaoConnection | null = null;
    if (stored) {
      const { credentials: _bindings, ...rest } = stored;
      void _bindings;
      connection = rest;
    }
    return { scope: kind, available: true, label: target.label, connection, references };
  });

  ipcMain.handle(IPC.openbaoSaveConnection, (_e, scope: unknown, input: unknown): Promise<OpenBaoWriteResult> => changingCredentials(async () => {
    const target = await openBaoTarget(scope);
    if (!target) return NO_OPENBAO_TARGET;
    const parsed = sanitiseOpenBaoScopes({ [target.scopeId]: input })[target.scopeId];
    const checked = parsed ? checkOpenBaoConnection(parsed) : { ok: false as const, problems: ['The connection is incomplete.'] };
    if (!checked.ok) return { ok: false, message: checked.problems.join(' ') };
    const next = checked.connection;
    try {
      const saved = await writeConfig((cfg) => {
        const current = cfg.openbaoScopes[target.scopeId];
        const moved = current && (current.url !== next.url || current.namespace !== next.namespace
          || current.kvMount !== next.kvMount || current.pathPrefix !== next.pathPrefix);
        if (moved && Object.keys(current.credentials).length > 0) return null;
        return {
          openbaoScopes: { ...cfg.openbaoScopes, [target.scopeId]: { ...next, credentials: current?.credentials ?? {} } },
        };
      });
      if (saved === null) {
        return { ok: false, message: 'Stop using OpenBao for every credential here before moving to a different server or path.' };
      }
    } catch {
      return { ok: false, message: 'The connection could not be saved.' };
    }
    openBaoClient.forget(target.scopeId);
    return { ok: true, message: 'Connection saved.' };
  }));

  ipcMain.handle(IPC.openbaoTest, async (_e, scope: unknown): Promise<OpenBaoTestResult> => {
    const target = await openBaoTarget(scope);
    const stored = target ? (await readConfig()).openbaoScopes[target.scopeId] : undefined;
    if (!target || !stored) return { status: 'incomplete', message: describeOpenBaoTest('incomplete'), references: [] };
    const bindings = Object.entries(stored.credentials).map(([credentialRef, binding]) => ({ credentialRef, binding }));
    return openBaoClient.test(target.scopeId, stored, bindings);
  });

  ipcMain.handle(IPC.openbaoMigrate, (_e, scope: unknown, refs: unknown): Promise<OpenBaoMigrationResult> => changingCredentials(async () => {
    const refused = (message: string): OpenBaoMigrationResult => ({ ok: false, activated: false, message, references: [] });
    const target = await openBaoTarget(scope);
    if (!target) return refused(NO_OPENBAO_TARGET.message);
    const cfg = await readConfig();
    const stored = cfg.openbaoScopes[target.scopeId];
    if (!stored) return refused(describeOpenBaoTest('incomplete'));
    const wanted = Array.isArray(refs) ? refs.filter((r): r is CredentialRef => target.refs.includes(r as CredentialRef)) : [];
    // The original is read with OpenBao out of the picture, so a retry can never
    // copy a value from OpenBao back onto itself.
    const localOnly: AppConfig = { ...cfg, openbaoScopes: {} };
    return migrateToOpenBao({
      references: wanted.map((credentialRef) => ({
        credentialRef,
        binding: stored.credentials[credentialRef] ?? defaultOpenBaoBinding(credentialRef),
        active: Boolean(stored.credentials[credentialRef]),
      })),
      readOriginal: async (credentialRef) => {
        const r = await resolveWorkspaceCredential({ workspaceId: target.settings ? 'settings' : target.scopeId, credentialRef }, localOnly, credentialSourceIO);
        return r.ok ? { ok: true, value: r.value } : { ok: false, message: r.message };
      },
      store: (binding, value) => openBaoClient.storeVerified(target.scopeId, stored, binding, value, { overwrite: false }),
      activate: (verified) => setOpenBaoBindings(target.scopeId, (current) => ({
        ...current,
        ...Object.fromEntries(verified.map((v) => [v.credentialRef, v.binding])),
      })),
    });
  }));

  ipcMain.handle(IPC.openbaoSaveSecret, (_e, scope: unknown, ref: unknown, value: unknown): Promise<OpenBaoWriteResult> => changingCredentials(async () => {
    const target = await openBaoTarget(scope);
    if (!target) return NO_OPENBAO_TARGET;
    if (!target.refs.includes(ref as CredentialRef)) return { ok: false, message: 'That credential does not belong here.' };
    const credentialRef = ref as CredentialRef;
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (checkCredentialValue(trimmed) !== 'ok') return { ok: false, message: 'That is not a single credential value.' };
    const stored = (await readConfig()).openbaoScopes[target.scopeId];
    if (!stored) return { ok: false, message: describeOpenBaoTest('incomplete') };
    const binding = stored.credentials[credentialRef] ?? defaultOpenBaoBinding(credentialRef);
    const r = await openBaoClient.storeVerified(target.scopeId, stored, binding, trimmed, { overwrite: true });
    if (!r.ok) return { ok: false, message: OPENBAO_REASON_TEXT[r.reason] };
    const saved = await setOpenBaoBindings(target.scopeId, (c) => ({ ...c, [credentialRef]: binding }));
    return saved
      ? { ok: true, message: 'Stored in OpenBao and verified.' }
      : { ok: false, message: 'Stored in OpenBao, but the switch could not be saved.' };
  }));

  ipcMain.handle(IPC.openbaoDeleteSecret, (_e, scope: unknown, ref: unknown, args: unknown): Promise<OpenBaoWriteResult> => changingCredentials(async () => {
    if ((args as { confirmed?: unknown } | null)?.confirmed !== true) return { ok: false, message: 'Deleting needs confirmation.' };
    const target = await openBaoTarget(scope);
    if (!target) return NO_OPENBAO_TARGET;
    if (!target.refs.includes(ref as CredentialRef)) return { ok: false, message: 'That credential does not belong here.' };
    const credentialRef = ref as CredentialRef;
    const stored = (await readConfig()).openbaoScopes[target.scopeId];
    if (!stored) return { ok: false, message: describeOpenBaoTest('incomplete') };
    if (stored.credentials[credentialRef]) return { ok: false, message: 'Stop using OpenBao for this credential before deleting it.' };
    const r = await openBaoClient.deleteField(target.scopeId, stored, defaultOpenBaoBinding(credentialRef));
    return r.ok ? { ok: true, message: 'Deleted from OpenBao.' } : { ok: false, message: OPENBAO_REASON_TEXT[r.reason] };
  }));

  ipcMain.handle(IPC.openbaoDeactivate, (_e, scope: unknown, ref: unknown): Promise<OpenBaoWriteResult> => changingCredentials(async () => {
    const target = await openBaoTarget(scope);
    if (!target) return NO_OPENBAO_TARGET;
    if (!target.refs.includes(ref as CredentialRef)) return { ok: false, message: 'That credential does not belong here.' };
    const saved = await setOpenBaoBindings(target.scopeId, (current) => {
      const next = { ...current };
      delete next[ref as CredentialRef];
      return next;
    });
    return saved
      ? { ok: true, message: 'This credential no longer uses OpenBao. The copy in OpenBao was kept.' }
      : { ok: false, message: 'The change could not be saved.' };
  }));

  ipcMain.handle(IPC.openbaoCleanupOriginal, (_e, scope: unknown, ref: unknown, args: unknown): Promise<OpenBaoWriteResult> => changingCredentials(async () => {
    if ((args as { confirmed?: unknown } | null)?.confirmed !== true) return { ok: false, message: 'Removing the local copy needs confirmation.' };
    const target = await openBaoTarget(scope);
    if (!target) return NO_OPENBAO_TARGET;
    if (!target.refs.includes(ref as CredentialRef)) return { ok: false, message: 'That credential does not belong here.' };
    const credentialRef = ref as CredentialRef;
    const legacy = isLegacyCredentialRef(credentialRef);
    const stored = (await readConfig()).openbaoScopes[target.scopeId];
    const binding = stored?.credentials[credentialRef];
    let otherUsers: number | null = 0;
    if (!target.settings) {
      const listed = await workspaceListing();
      const cfg = await readConfig();
      otherUsers = listed?.ok
        ? listed.workspaces.flatMap((e) => (e.status === 'ok' ? [e.document] : [])).filter((d) =>
          d.workspaceId !== target.scopeId
          && (d.backend.credentialRef === credentialRef || aiCredentialRefOf('per-workspace', d) === credentialRef)
          && !openBaoSourceFor(credentialRef, d.workspaceId, cfg)).length
        : null;
    }
    const blocked = cleanupBlocker({ legacy, settingsScope: target.settings, active: Boolean(binding), otherUsers });
    if (blocked) return { ok: false, message: blocked };
    // The copy in OpenBao must be readable now, or the local copy is the only one left.
    const live = await openBaoClient.readField(target.scopeId, stored, binding);
    if (!live.ok) return { ok: false, message: `The local copy was kept. ${OPENBAO_REASON_TEXT[live.reason]}` };
    const removed = legacy
      ? await clearLegacySecret(blobFilenameFor(credentialRef))
      : (await clearCredentialRefSecret(credentialRef)).ok;
    return removed ? { ok: true, message: 'The saved local copy was removed.' } : { ok: false, message: 'The local copy could not be removed.' };
  }));

  ipcMain.handle(
    IPC.standupGenerate,
    async (_e, args: StandupGenerateArgs): Promise<StandupGenerateResult> => {
      try {
        const cfg = await readConfig();
        const windowHours =
          args.window === '24h' ? 24
          : args.window === '48h' ? 48
          : args.window === '7d' ? 168
          : (args.customWindowHours ?? 48);
        // The active workspace only (VERM-48, services/workspaceStandup.ts):
        // one workspace identity for the Anthropic key, the projects and the
        // YouTrack connection. Any scope a caller sends is ignored.
        return await generateWorkspaceStandup({
          ...workspaceReportSource(cfg),
          beginAi: () => beginAi(args.workspaceId),
          generate: (key, issues) => claude.generateStandupReport(key, issues, cfg.modelForStandup),
          cutoffMs: Date.now() - windowHours * 60 * 60 * 1000,
        });
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Stand-up generation failed.' };
      }
    },
  );

  ipcMain.handle(
    IPC.standupSave,
    async (_e, args: StandupSaveArgs): Promise<StandupSaveResult> => {
      try {
        await standupService.saveToFile(
          args.markdown,
          args.folder,
          args.dateStr,
          args.timeStr,
        );
        return { ok: true };
      } catch (e) {
        const err = e as { message?: string };
        return { ok: false, error: err.message ?? 'Failed to save file.' };
      }
    },
  );

  ipcMain.handle(IPC.timerCheckpoint, async (_e, data: TimerCheckpointData): Promise<void> => {
    await checkpoint.writeCheckpoint(data);
  });

  // VERM-168: Stop & log and crash recovery run in the main process, which owns
  // the checkpoint and outlives every view, so a timer's time is logged at most once.
  checkpoint.timerStore().setPoster(postWorklogClassified);
  checkpoint.timerStore().setCredentialCheck(checkWorklogCredential);

  ipcMain.handle(
    IPC.timerStopAndLog,
    (_e, data: TimerCheckpointData, minutes: number): Promise<TimerStopResult> =>
      checkpoint.timerStore().stopAndLog(data, minutes),
  );

  ipcMain.handle(IPC.timerRecover, (): Promise<TimerRecoveryReport> => checkpoint.timerStore().recover());

  ipcMain.handle(
    IPC.timerResolveUncertain,
    (_e, id: string, action: UncertainWorklogAction): Promise<UncertainWorklogResult> =>
      checkpoint.timerStore().resolveUncertain(id, action),
  );

  // VERM-207: the user's choice for held time. Discarding needs `confirmed: true`.
  ipcMain.handle(
    IPC.timerResolveHeld,
    (_e, id: string, action: HeldWorklogAction): Promise<HeldWorklogResult> =>
      checkpoint.timerStore().resolveHeld(id, action),
  );

  ipcMain.handle(IPC.timerClearCheckpoint, async (): Promise<void> => {
    await checkpoint.clearCheckpoint();
  });

  ipcMain.handle(IPC.timerSetQuitProtection, (_e, active: boolean): void => {
    quitProtected = active;
  });

  ipcMain.handle(IPC.timerProceedQuit, (): void => {
    forceQuit();
  });

  ipcMain.handle(IPC.quitSetUnsavedState, (_e, state: unknown, queryId?: unknown): void => {
    // null answers a question without a report: the page has no guard yet.
    if (state !== null || queryId === undefined) unsavedState = normaliseUnsavedState(state);
    unsavedQuery.answer(queryId, unsavedState);
  });

  ipcMain.handle(IPC.quitProceed, (_e, choice: unknown): void => {
    if (choice !== 'save' && choice !== 'discard') return;
    if (promptScope === 'window' && windowChoiceHandler) {
      promptScope = 'quit';
      windowChoiceHandler(choice);
      return;
    }
    quitChoice = choice;
    app.quit();
  });

  // ─── Board configuration ────────────────────────────────────────────────────

  ipcMain.handle(IPC.getBoardConfig, async (_e, projectId: string, workspaceId?: unknown): Promise<BoardConfig> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      // The workspace's own board settings (VERM-53): the one the board shows
      // when the renderer names it (VERM-134), else the active one.
      const wsId = typeof workspaceId === 'string' && workspaceId ? workspaceId : (await activeWorkspaceContext()).workspaceId;
      const doc = await perWorkspaceDocument(wsId);
      return doc?.boards[projectId] ?? defaultBoardConfig(projectId);
    }
    // Ensure Article is loaded (no-op if already cached).
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (cfg.youtrackUrl && token && !articleConfig.getCachedConfig()) {
      try { await articleConfig.load(cfg.youtrackUrl, token); } catch { /* ignore */ }
    }
    return articleConfig.getBoardConfig(projectId);
  });

  ipcMain.handle(IPC.saveBoardConfig, async (_e, config: BoardConfig, base: BoardConfig, workspaceId?: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      const r = await editActiveWorkspace((doc) => {
        if (!workspaceProjectIds(doc).includes(config.boardId)) {
          return `Project ${config.boardId} is not in the active workspace; its board settings were not saved.`;
        }
        // Only what changed from `base` is written (VERM-151).
        if (typeof base !== 'object' || base === null) return 'The change did not say which board settings it was made from. Nothing was saved.';
        const plan = planBoardSave(doc, base, config);
        return plan.ok ? { base: plan.base, edited: plan.edited } : plan.error;
      }, workspaceId);
      if (!r.ok) notifySyncStatus({ kind: 'storage-blocked', message: r.error });
      return r;
    }
    if (!articleConfig.updateBoardConfig(config)) {
      notifySyncStatus({ kind: 'storage-blocked', message: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE });
      return { ok: false, error: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE };
    }
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (cfg.youtrackUrl && token) articleConfig.scheduleSave(cfg.youtrackUrl, token);
    return { ok: true };
  });

  // ─── Priority Desk "Not this week" dismissals (VERM-6) ───────────────────────
  // Same shape as the board-config handlers above: read/write the Article
  // cache, schedule a debounced remote write. No local-file fallback — like
  // board colors, this is non-critical UI state, not something the app needs
  // to function offline.

  ipcMain.handle(IPC.getDismissals, async (): Promise<Dismissals> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      const doc = await perWorkspaceDocument((await activeWorkspaceContext()).workspaceId);
      return doc?.dismissals ?? {};
    }
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (cfg.youtrackUrl && token && !articleConfig.getCachedConfig()) {
      try { await articleConfig.load(cfg.youtrackUrl, token); } catch { /* ignore */ }
    }
    return articleConfig.getDismissals();
  });

  ipcMain.handle(IPC.runwayGet, async (_e, args: RunwayGetArgs): Promise<RunwayResult> => {
    try {
      // storeForIssue rejects a malformed or bare ID before any store is used.
      const issueId = args.issueId as NamespacedIssueId;
      const entry = await storeForIssue(runwayStores, issueId).get(args.workspaceId, issueId);
      return { ok: true, entry };
    } catch (e) {
      return runwayFailure(e);
    }
  });

  ipcMain.handle(IPC.runwayUpdate, async (_e, args: RunwayUpdateArgs): Promise<RunwayResult> => {
    try {
      const issueId = args.issueId as NamespacedIssueId;
      const entry = await runwayEditGate.run(
        () => storeForIssue(runwayStores, issueId).update(args.workspaceId, issueId, args.patch),
        typeof args.workspaceId === 'string' && args.workspaceId ? { workspaces: [args.workspaceId] } : 'all',
      );
      return { ok: true, entry };
    } catch (e) {
      return runwayFailure(e);
    }
  });

  ipcMain.handle(IPC.runwayList, async (_e, args: RunwayListArgs): Promise<RunwayListResult> => {
    try {
      if (typeof args?.workspaceId !== 'string' || args.workspaceId.length === 0) {
        throw new Error('A workspace ID is required');
      }
      return { ok: true, entries: await runwayStores.jira.list(args.workspaceId) };
    } catch (e) {
      return runwayFailure(e);
    }
  });

  // Workspace Runway order (VERM-82). The rules — workspace resolved here from
  // the configuration, writes for the active workspace only, a ticket on the
  // workspace's own tracker, every write through runwayGate — live in
  // services/runwayItemIpc.ts, where they are unit-tested.
  async function runwayWorkspaces() {
    const { choices, legacyHint } = await workspaceChoices();
    return {
      activeId: resolveActiveWorkspaceId(choices, await readStoredActiveWorkspaceId(), legacyHint),
      workspaces: choices,
    };
  }
  // Clear Runway recovery copies (VERM-224): records beside the Runway
  // database, backups in the pre-import backup directory.
  const runwayClearRecovery = () =>
    createRunwayClearRecoveryStore(app.getPath('userData'), path.join(app.getPath('userData'), RUNWAY_BACKUP_DIRNAME));
  const runwayItems = createRunwayItemHandlers({
    store: openRunwayItemStore,
    gate: runwayEditGate,
    workspaces: runwayWorkspaces,
    generation: activeWorkspaceGeneration,
    clear: {
      get recovery() {
        return runwayClearRecovery();
      },
      backup: async () => {
        const dir = path.join(app.getPath('userData'), RUNWAY_BACKUP_DIRNAME);
        const written = await writeRunwayBackup(openJiraRunwayStore().db, dir);
        pruneRunwayBackups(dir, RUNWAY_BACKUP_KEEP, [written, ...runwayClearRecovery().protectedBackups()]);
        return written;
      },
    },
  });
  ipcMain.handle(IPC.runwayItemsList, (_e, args) => runwayItems.list(args));
  ipcMain.handle(IPC.runwayItemsAddIssue, (_e, args) => runwayItems.addIssue(args));
  ipcMain.handle(IPC.runwayItemsAddIssueAtNumber, (_e, args) => runwayItems.addIssueAtNumber(args));
  ipcMain.handle(IPC.runwayItemsAddSection, (_e, args) => runwayItems.addSection(args));
  ipcMain.handle(IPC.runwayItemsAddNote, (_e, args) => runwayItems.addNote(args));
  ipcMain.handle(IPC.runwayItemsRemove, (_e, args) => runwayItems.remove(args));
  ipcMain.handle(IPC.runwayItemsMove, (_e, args) => runwayItems.move(args));
  ipcMain.handle(IPC.runwayItemsAddIssueAbove, (_e, args) => runwayItems.addIssueAbove(args));
  ipcMain.handle(IPC.runwayItemsMoveAbove, (_e, args) => runwayItems.moveAbove(args));
  ipcMain.handle(IPC.runwayItemsMoveToNumber, (_e, args) => runwayItems.moveToNumber(args));
  ipcMain.handle(IPC.runwayItemsMoveUp, (_e, args) => runwayItems.moveUp(args));
  ipcMain.handle(IPC.runwayItemsMoveDown, (_e, args) => runwayItems.moveDown(args));
  ipcMain.handle(IPC.runwayClear, (_e, args) => runwayItems.clear(args));
  ipcMain.handle(IPC.runwayClearRecovery, (_e, args) => runwayItems.clearRecovery(args));
  ipcMain.handle(IPC.runwayClearRestore, (_e, args) => runwayItems.clearRestore(args));
  ipcMain.handle(IPC.runwayClearDismiss, (_e, args) => runwayItems.clearDismiss(args));

  // Work in ConTower (VERM-126): the optional ConTower API client. The
  // workspace's tracker and instance are resolved here from its configuration
  // (rules in services/contowerClient.ts, unit-tested there). Only these two
  // handlers reach it; no Runway, sort or import handler does (VERM-106).
  async function contowerWorkspace(workspaceId: string): Promise<ContowerWorkspaceTarget> {
    if (isDocumentStorage(workspaceStorageMode())) {
      const doc = await perWorkspaceDocument(workspaceId);
      if (!doc) return null;
      return doc.backend.kind === 'jira'
        ? { kind: 'jira', cloudId: doc.backend.cloudId, siteUrl: doc.backend.siteUrl }
        : { kind: 'youtrack', serverUrl: doc.backend.serverUrl };
    }
    const legacy = await loadLegacyWorkspaceConfig();
    if (!legacy?.workspaces.some((w) => w.id === workspaceId)) return null;
    return { kind: 'youtrack', serverUrl: (await readConfig()).youtrackUrl };
  }
  // A Jira workspace with no cloudId yet (VERM-127): detect it without any
  // interaction (tenant_info needs no auth) and save it on that workspace, so
  // the click carries on. Saving is best effort: the detected value is used
  // for this click either way. E2e reads it from VERMILIAN_E2E_JIRA_CLOUD_ID.
  async function detectContowerJiraCloudId(workspaceId: string, siteUrl: string): Promise<string | null> {
    const cloudId = IS_E2E ? process.env.VERMILIAN_E2E_JIRA_CLOUD_ID?.trim() || null : await jira.detectCloudId(siteUrl);
    if (!cloudId) return null;
    const saved = await editActiveWorkspace((base) => {
      if (base.backend.kind !== 'jira') return 'The workspace is not a Jira workspace.';
      if (base.backend.cloudId) return base;
      return { ...base, backend: { ...base.backend, cloudId } };
    }, workspaceId);
    if (!saved.ok) console.warn(`[vermilian] ConTower: detected Jira cloudId not saved on workspace ${workspaceId}: ${saved.error}`);
    return cloudId;
  }
  const contower = createContowerClient({
    config: async () => (await readConfig()).contower,
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    appVersion: app.getVersion(),
    resolveWorkspace: contowerWorkspace,
    detectJiraCloudId: detectContowerJiraCloudId,
    onCall: () => {
      contowerCalls += 1;
    },
  });
  ipcMain.handle(IPC.contowerHealth, (_e, args) => contower.health(args));
  ipcMain.handle(IPC.contowerWork, (_e, args) => contower.work(args));

  // Runway tickets' tracker data (VERM-84), read on the workspace's own
  // connection only:
  //   - a Jira workspace: its own Jira provider (workspaceJiraProvider);
  //   - a YouTrack workspace under per-workspace storage: its own server and
  //     credential reference, resolved with no fallback — the Settings
  //     YouTrack token is never used;
  //   - a YouTrack workspace under legacy shared storage: the Settings
  //     YouTrack connection. In that mode no workspace has a credential of
  //     its own; every board, search and detail read already uses the
  //     Settings connection, so it is the workspace's own, not a fallback.
  // A connection that fails is the read's error; no other credential is
  // tried. The rules live in services/runwayTicketFetch.ts (unit-tested).
  async function runwayReader(workspaceId: string, tracker: TrackerKind): Promise<RunwayReaderResult> {
    if (tracker === 'jira') {
      // workspaceJiraProvider observes the workspace's Jira connection.
      const r = await workspaceJiraProvider(workspaceId);
      if (!r.ok) return { ok: false, code: r.reason === 'error' ? 'refresh-failed' : r.reason, error: r.message };
      return { ok: true, reader: jiraRunwayReader(r.provider, workspaceAdmission(r.provider, r.doc)) };
    }
    const cfg = await readConfig();
    const perWorkspace = isDocumentStorage(workspaceStorageMode());
    const ticket = trackerContext.begin(`youtrack:${workspaceId}`); // before resolution (VERM-248 final review)
    const yt = perWorkspace
      ? await workspaceYouTrackConnection(await perWorkspaceDocument(workspaceId), cfg)
      : await trackerConnection(cfg);
    if (perWorkspace) trackerContext.observe(`youtrack:${workspaceId}`, ['per-workspace', workspaceId, ...connectionMaterial(yt)], ticket);
    if (!yt.ok) return { ok: false, code: 'credential', error: yt.error };
    return { ok: true, reader: youtrackRunwayReader(youtrackTracker(yt.url, yt.token)), serverKey: youtrackServerKey(yt.url) };
  }
  // The context is checked again once the connection is open, before any
  // ticket is read (VERM-204).
  ipcMain.handle(IPC.runwayItemsResolve, (_e, args: unknown) =>
    trackerContext.guard(contextOf(args), (ensure) =>
      createRunwayTicketFetch({
        workspaces: runwayWorkspaces,
        items: (workspaceId) => openRunwayItemStore().list(workspaceId),
        reader: async (workspaceId, tracker) => {
          const opened = await runwayReader(workspaceId, tracker);
          ensure();
          return opened;
        },
        fieldIdentity: createFieldIdentityStore(app.getPath('userData')),
      })(args),
    ).catch((e: unknown) => {
      throw trackerIpcError(e);
    }),
  );

  // Each YouTrack project's Priority bundle order (VERM-92), for the All tasks
  // Tracker priority sort: read-only, on the workspace's own YouTrack
  // connection — the same one runwayReader opens — and only for a configured
  // YouTrack workspace. The rules live in services/priorityOrders.ts.
  const youtrackPriorityOrders = createPriorityOrders({
    async connection(workspaceId) {
      const { workspaces } = await runwayWorkspaces();
      const workspace = workspaces.find((w) => w.id === workspaceId);
      if (!workspace) return { ok: false, error: `No workspace ${workspaceId} is configured` };
      if (runwayWorkspaceTracker(workspace) !== 'youtrack') return { ok: false, error: 'Not a YouTrack workspace.' };
      const cfg = await readConfig();
      const yt =
        isDocumentStorage(workspaceStorageMode())
          ? await workspaceYouTrackConnection(await perWorkspaceDocument(workspaceId), cfg)
          : await trackerConnection(cfg);
      if (!yt.ok) return { ok: false, error: yt.error };
      const provider = youtrackTracker(yt.url, yt.token);
      return { ok: true, read: (projectShortName) => provider.getPriorityValues(projectShortName) };
    },
  });
  ipcMain.handle(IPC.youtrackPriorityOrders, (_e, args) => youtrackPriorityOrders(args));

  // The workspace's tracker's link types (VERM-96), for its prerequisite link
  // type picker: read-only, on the workspace's own connection — the Jira
  // provider, or its own YouTrack server and credential — never another's.
  // Per-workspace storage only: the setting lives in the workspace's article.
  ipcMain.handle(IPC.workspaceLinkTypes, async (_e, workspaceId: unknown): Promise<TrackerLinkTypesResult> => {
    try {
      if (typeof workspaceId !== 'string' || workspaceId === '') return { ok: false, message: 'No workspace ID was given.' };
      const doc = await perWorkspaceDocument(workspaceId);
      if (!doc) return { ok: false, message: `No workspace ${workspaceId} is configured.` };
      if (doc.backend.kind === 'jira') {
        const r = await workspaceJiraProvider(workspaceId);
        if (!r.ok) return { ok: false, message: r.message };
        return { ok: true, types: await r.provider.getLinkTypes() };
      }
      const yt = await workspaceYouTrackConnection(doc, await readConfig());
      if (!yt.ok) return { ok: false, message: yt.error };
      return { ok: true, types: await youtrackTracker(yt.url, yt.token).getLinkTypes() };
    } catch (e) {
      return { ok: false, message: (e as Error).message || 'The link types could not be read.' };
    }
  });

  // Adding a ticket by key or link (VERM-86): the link must be on the
  // workspace's own tracker host, the exact key is read once on the same
  // connection as the refresh (runwayReader), and the add goes through the
  // Runway write handlers above. Search and detail admission are unchanged.
  // The rules live in services/runwayAddByReference.ts (unit-tested).
  // A workspace's own tracker address: its YouTrack server URL or Jira site
  // URL, '' when it has none for that tracker. Shared by the add by reference
  // and the import match, so both check links against the same host.
  async function runwayTrackerBaseUrl(workspaceId: string, tracker: TrackerKind): Promise<string> {
    if (tracker === 'jira' || isDocumentStorage(workspaceStorageMode())) {
      const backend = (await perWorkspaceDocument(workspaceId))?.backend;
      if (backend?.kind === 'jira') return tracker === 'jira' ? backend.siteUrl : '';
      if (backend?.kind === 'youtrack') return tracker === 'youtrack' ? backend.serverUrl : '';
      return '';
    }
    return (await readConfig()).youtrackUrl ?? '';
  }
  const addRunwayByReference = createRunwayAddByReference({
    workspaces: runwayWorkspaces,
    trackerBaseUrl: runwayTrackerBaseUrl,
    items: (workspaceId) => openRunwayItemStore().list(workspaceId),
    reader: runwayReader,
    generation: activeWorkspaceGeneration,
    addIssueOnce: (args) => runwayItems.addIssueOnce(args),
  });
  ipcMain.handle(IPC.runwayItemsAddByReference, (_e, args) => addRunwayByReference(args));

  // Matching an imported schedule's tickets (VERM-101): read-only, each group
  // through the existing workspace chosen for it, on that workspace's own
  // connection (runwayReader) and no other. Nothing is written. The rules
  // live in services/runwayImportMatch.ts (unit-tested).
  // A workspace's tracker connection as a comparable key (VERM-104): tracker,
  // server or site, email and credential reference; null when it is gone.
  // Under legacy storage every workspace uses the one configured YouTrack.
  const LEGACY_YOUTRACK_CREDENTIAL_REF = 'legacy-youtrack-token';
  async function applyConnectionKey(workspaceId: string): Promise<string | null> {
    if (isDocumentStorage(workspaceStorageMode())) {
      const doc = await perWorkspaceDocument(workspaceId);
      return doc ? trackerConnectionKey(doc.backend) : null;
    }
    const legacy = await loadLegacyWorkspaceConfig();
    if (!legacy?.workspaces.some((w) => w.id === workspaceId)) return null;
    return trackerConnectionKey({ kind: 'youtrack', serverUrl: (await readConfig()).youtrackUrl ?? '', credentialRef: LEGACY_YOUTRACK_CREDENTIAL_REF });
  }
  // The match's connection for one group, resolved from one reading of the
  // workspace's settings: the key, the host links are checked against and the
  // reader all come from that reading, so a result read on one site cannot be
  // labelled as another's. Same connection rules as runwayReader.
  async function runwayImportConnection(workspaceId: string, tracker: TrackerKind): Promise<RunwayImportConnection | null> {
    if (isDocumentStorage(workspaceStorageMode())) {
      const doc = await perWorkspaceDocument(workspaceId);
      if (!doc) return null;
      const b = doc.backend;
      const baseUrl = b.kind === 'jira' ? (tracker === 'jira' ? b.siteUrl : '') : tracker === 'youtrack' ? b.serverUrl : '';
      return {
        key: trackerConnectionKey(b),
        baseUrl,
        async open(): Promise<RunwayReaderResult> {
          if (tracker !== b.kind) return { ok: false, code: 'credential', error: `This workspace is not on ${tracker === 'jira' ? 'Jira' : 'YouTrack'}.` };
          if (b.kind === 'jira') {
            const r = await workspaceJiraProvider(workspaceId, doc);
            if (!r.ok) return { ok: false, code: r.reason === 'error' ? 'refresh-failed' : r.reason, error: r.message };
            return { ok: true, reader: jiraRunwayReader(r.provider, workspaceAdmission(r.provider, r.doc)) };
          }
          const yt = await workspaceYouTrackConnection(doc, await readConfig());
          if (!yt.ok) return { ok: false, code: 'credential', error: yt.error };
          return { ok: true, reader: youtrackRunwayReader(youtrackTracker(yt.url, yt.token)) };
        },
      };
    }
    // Legacy storage: every workspace uses the one Settings YouTrack, read once here.
    const legacy = await loadLegacyWorkspaceConfig();
    if (!legacy?.workspaces.some((w) => w.id === workspaceId)) return null;
    const cfg = await readConfig();
    const url = cfg.youtrackUrl ?? '';
    return {
      key: trackerConnectionKey({ kind: 'youtrack', serverUrl: url, credentialRef: LEGACY_YOUTRACK_CREDENTIAL_REF }),
      baseUrl: tracker === 'youtrack' ? url : '',
      async open(): Promise<RunwayReaderResult> {
        if (tracker !== 'youtrack') return { ok: false, code: 'credential', error: 'Under shared storage a workspace’s tickets are read on YouTrack.' };
        const token = await loadYtToken(cfg);
        if (!url || !token) return { ok: false, code: 'credential', error: 'YouTrack is not configured.' };
        return { ok: true, reader: youtrackRunwayReader(youtrackTracker(url, token)) };
      },
    };
  }
  const matchRunwayImport = createRunwayImportMatch({
    workspaces: runwayWorkspaces,
    connection: runwayImportConnection,
  });
  ipcMain.handle(IPC.runwayImportMatch, (_e, args) => matchRunwayImport(args));
  // The tickets already on a destination Runway (VERM-105), read on that
  // workspace's own connection — resolved once — for a repeat import.
  const identifyRunwayImport = createRunwayImportIdentify({ workspaces: runwayWorkspaces, connection: runwayImportConnection });
  ipcMain.handle(IPC.runwayImportIdentify, (_e, args) => identifyRunwayImport(args));

  // Choosing a Markdown schedule for the import preview (VERM-102): the
  // native picker, then the file's name and text, read-only, at most 1 MiB
  // (services/runwayMarkdownFile.ts). Separate from the snapshot import's
  // runwayImportPreview.
  ipcMain.handle(IPC.runwayMarkdownOpen, async (e): Promise<RunwayMarkdownOpenResult> => {
    const options: Electron.OpenDialogOptions = {
      title: 'Import a schedule from Markdown',
      defaultPath: app.getPath('documents'),
      buttonLabel: 'Preview import',
      filters: [{ name: 'Markdown schedule', extensions: [...RUNWAY_MARKDOWN_EXTENSIONS] }],
      properties: ['openFile'],
    };
    const parent = BrowserWindow.fromWebContents(e.sender);
    const choice = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    if (choice.canceled || choice.filePaths.length === 0) return { ok: true, canceled: true };
    return readRunwayMarkdownFile(choice.filePaths[0]);
  });

  // Applying the Markdown import preview (VERM-104): check that each group's
  // connection is the one previewed and verify its tickets on it, then under
  // the write gate check again, check the destinations, back up the Runway
  // database, create the new workspaces and fill their Runways in one
  // transaction. The rules live in services/runwayMarkdownApply.ts
  // (unit-tested); this supplies the workspace configuration for the storage
  // mode in use. Legacy edits go through services/legacyWorkspaceEdit.ts,
  // which changes only the one workspace and never prunes projects.
  const legacyEdit: LegacyWorkspaceEditDeps = {
    read: loadLegacyWorkspaceConfig,
    updateShared: (config) => articleConfig.updateWorkspaceConfig(config),
    writeLocal: writeWorkspaceConfig,
    scheduleShared: () => {
      void (async () => {
        const cfg = await readConfig();
        const token = await loadYtToken(cfg);
        if (cfg.youtrackUrl && token) articleConfig.scheduleSave(cfg.youtrackUrl, token);
      })();
    },
    refusedMessage: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE,
  };
  // Per-workspace create and cleanup keep the new workspace's identity, and
  // remove exactly the articles this Apply wrote (services/runwayApplyWorkspaces.ts).
  const perWorkspaceApply = createPerWorkspaceApplyWorkspaces({
    async client() {
      const guard = await storageGuard('per-workspace');
      if (!guard.allowed) return guard.message;
      return (await workspaceArticleClient()) ?? NOT_CONFIGURED_WS.message;
    },
    generateWorkspaceId,
  });
  const legacyApply = createLegacyApplyWorkspaces({
    edit: legacyEdit,
    connectionKey: applyConnectionKey,
    generateWorkspaceId: () => `workspace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });
  const applyWorkspaces: ApplyWorkspaceStore = {
    async list() {
      if (workspaceStorageMode() === 'machine-local') {
        const listed = await workspaceListing();
        if (!listed.ok) throw new Error(listed.message);
        return listed.workspaces.flatMap((e) => (e.status === 'ok' ? [{ id: e.document.workspaceId, name: e.document.name }] : []));
      }
      return isDocumentStorage(workspaceStorageMode()) ? perWorkspaceApply.list() : legacyApply.list();
    },
    async create(name, connectionWorkspaceId, expectedKey) {
      if (isDocumentStorage(workspaceStorageMode())) return perWorkspaceApply.create(name, connectionWorkspaceId, expectedKey);
      return legacyApply.create(name, connectionWorkspaceId, expectedKey);
    },
    async remove(workspaceId, articleIds) {
      if (isDocumentStorage(workspaceStorageMode())) return perWorkspaceApply.remove(workspaceId, articleIds);
      return legacyApply.remove(workspaceId, articleIds);
    },
  };
  const runwayBackupDir = () => path.join(app.getPath('userData'), RUNWAY_BACKUP_DIRNAME);
  const applyRunwayImport = createRunwayMarkdownApply({
    workspaces: applyWorkspaces,
    match: matchRunwayImport,
    identify: identifyRunwayImport,
    connectionKey: applyConnectionKey,
    gate: runwayEditGate,
    store: () => {
      const items = openRunwayItemStore();
      // e2e only: the rows cannot be written, so a failed Apply can be tested (VERM-225).
      // Compiled out of every non-e2e package (__VERMILIAN_E2E_BUILD__ is false there), so no
      // preview or release session can turn it on, whatever its environment.
      if (__VERMILIAN_E2E_BUILD__ && IS_E2E && process.env.VERMILIAN_E2E_RUNWAY_APPLY_FAIL_WRITE === '1') {
        return { list: (id: string) => items.list(id), appendImport: () => { throw new Error('the Runway database refused the write (e2e)'); } };
      }
      return items;
    },
    backup: async () => {
      const dir = runwayBackupDir();
      const written = await writeRunwayBackup(openJiraRunwayStore().db, dir);
      pruneRunwayBackups(dir, RUNWAY_BACKUP_KEEP, [written, ...runwayClearRecovery().protectedBackups()]);
      return written;
    },
    // Replace existing Runway (VERM-225) records its recovery copy as Clear Runway does.
    get recovery() {
      return runwayClearRecovery();
    },
    // e2e only: hold before verification, so the dialog's frozen state can be tested.
    beforeVerify: async () => {
      const ms = IS_E2E ? Number(process.env.VERMILIAN_E2E_RUNWAY_APPLY_HOLD_MS ?? 0) : 0;
      if (Number.isFinite(ms) && ms > 0) await new Promise((r) => setTimeout(r, ms));
    },
  });
  ipcMain.handle(IPC.runwayMarkdownApply, (_e, args) => applyRunwayImport(args));

  // Export Markdown… (VERM-279, engine VERM-278): the workspace's whole
  // Runway, read under the write gate and written as Markdown in this
  // process (services/runwayMarkdownExport.ts), then the native Save As and an
  // atomic write. Read-only for Vermilian state; no tracker call. The Save
  // dialog is replaced in the main process by e2e, never shown in tests.
  // Under per-workspace storage the configuration is in YouTrack articles; when
  // they cannot be read the export goes by what is already known here (VERM-279).
  const EXPORT_CONFIG_TIMEOUT_MS = 10_000;
  const exportOffline = {
    activeId: readStoredActiveWorkspaceId,
    known: (id: string) =>
      knownExportWorkspace(
        {
          session: sessionWorkspaces,
          server: async () => (await readConfig()).youtrackUrl,
          activeId: readStoredActiveWorkspaceId,
          localNames: async () => new Map(((await readWorkspaceConfig())?.workspaces ?? []).map((w) => [w.id, w.name])),
          hasRows: (ws) => openRunwayItemStore().list(ws).length > 0,
        },
        id,
      ),
  };
  ipcMain.handle(IPC.runwayMarkdownExport, (e, args) =>
    exportRunwayMarkdownToFile(
      {
        workspaces: async () => {
          const perWorkspace = workspaceStorageMode() === 'per-workspace';
          const read = perWorkspace ? await answeredWithin(workspaceChoices().catch(() => null), EXPORT_CONFIG_TIMEOUT_MS) : await workspaceChoices();
          return read?.listingOk ? read.choices : null;
        },
        ...(workspaceStorageMode() === 'per-workspace' ? exportOffline : {}),
        store: openRunwayItemStore,
        gate: applicationWriteGate,
        chooseFile: async (suggestedName) => {
          const options: Electron.SaveDialogOptions = {
            title: 'Export Runway as Markdown',
            defaultPath: path.join(app.getPath('documents'), suggestedName),
            buttonLabel: 'Export',
            filters: [{ name: 'Markdown', extensions: ['md'] }],
            properties: ['createDirectory', 'showOverwriteConfirmation'],
          };
          const parent = BrowserWindow.fromWebContents(e.sender);
          const choice = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
          return choice.canceled || !choice.filePath ? null : choice.filePath;
        },
        confirmReplace: async (file) => {
          const options: Electron.MessageBoxOptions = {
            type: 'warning',
            title: 'Export Runway as Markdown',
            message: `“${path.basename(file)}” already exists. Replace it?`,
            detail: `.md was added to the name you typed, and ${path.dirname(file)} already has a file with that name. Replacing it overwrites its contents.`,
            buttons: ['Cancel', 'Replace'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          };
          const parent = BrowserWindow.fromWebContents(e.sender);
          const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
          return response === 1;
        },
        write: (file, text) => writeFileAtomic(file, text),
      },
      args,
    ),
  );

  ipcMain.handle(IPC.runwayExportSnapshot, async (e): Promise<RunwayExportSnapshotResult> => {
    try {
      const { db } = openJiraRunwayStore();
      const options: Electron.SaveDialogOptions = {
        title: 'Export Runway metadata snapshot',
        defaultPath: path.join(app.getPath('documents'), defaultSnapshotFileName()),
        buttonLabel: 'Export',
        filters: [{ name: 'Vermilian Runway snapshot', extensions: ['sqlite'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      };
      const parent = BrowserWindow.fromWebContents(e.sender);
      const choice = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      if (choice.canceled || !choice.filePath) return { ok: true, canceled: true };
      const summary = await exportRunwaySnapshot(db, choice.filePath);
      return {
        ok: true,
        canceled: false,
        snapshot: {
          path: summary.path,
          exportedAt: summary.exportedAt,
          exportedBy: summary.exportedBy,
          schemaVersion: summary.schemaVersion,
          rowCounts: summary.rowCounts,
        },
      };
    } catch (err) {
      return runwayFailure(err);
    }
  });

  ipcMain.handle(IPC.runwayImportPreview, async (e): Promise<RunwayImportPreviewResult> => {
    try {
      const { db } = openJiraRunwayStore();
      const options: Electron.OpenDialogOptions = {
        title: 'Import Runway metadata snapshot',
        defaultPath: app.getPath('documents'),
        buttonLabel: 'Preview import',
        filters: [{ name: 'Vermilian Runway snapshot', extensions: ['sqlite'] }],
        properties: ['openFile'],
      };
      const parent = BrowserWindow.fromWebContents(e.sender);
      const staged = await importSession().preview(async () => {
        const choice = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        return choice.canceled || choice.filePaths.length === 0 ? null : choice.filePaths[0];
      });
      if (!staged) return { ok: true, canceled: true };
      return {
        ok: true,
        canceled: false,
        preview: {
          token: staged.token,
          fileName: path.basename(staged.sourcePath),
          path: staged.sourcePath,
          fileModifiedAt: staged.fileModifiedAt,
          sizeBytes: staged.sizeBytes,
          schemaVersion: staged.originalSchemaVersion,
          exportedBy: staged.exportedBy,
          exportedAt: staged.exportedAt,
          warnings: await previewWarnings(db, staged),
          snapshotRowCounts: staged.rowCounts,
          liveRowCounts: runwayRowCounts(db),
          backupDir: path.join(app.getPath('userData'), RUNWAY_BACKUP_DIRNAME),
        },
      };
    } catch (err) {
      return runwayFailure(err);
    }
  });

  ipcMain.handle(
    IPC.runwayImportConfirm,
    async (_e, args: RunwayImportConfirmArgs): Promise<RunwayImportConfirmResult> => {
      try {
        const { db } = openJiraRunwayStore();
        const holdMs = e2eImportHoldMs();
        const result = await importSession().confirm(String(args?.token ?? ''), (staged) =>
          runwayEditGate.run(() =>
            importRunwaySnapshot(db, staged, {
              backupDir: path.join(app.getPath('userData'), RUNWAY_BACKUP_DIRNAME),
              hooks: holdMs ? { afterBackup: () => new Promise((r) => setTimeout(r, holdMs)) } : {},
            }),
          ),
        );
        return {
          ok: true,
          result: {
            backupPath: result.backupPath,
            rowCounts: result.rowCounts,
            previousRowCounts: result.previousRowCounts,
            prunedBackups: result.prunedBackups.length,
            pruneWarning: result.pruneWarning,
          },
        };
      } catch (err) {
        const backupPath = err instanceof RunwayImportError ? err.backupPath : undefined;
        return { ...runwayFailure(err), ...(backupPath ? { backupPath } : {}) };
      }
    },
  );

  ipcMain.handle(IPC.runwayImportCancel, (_e, args: RunwayImportConfirmArgs): { ok: true } => {
    importSession().cancel(String(args?.token ?? ''));
    return { ok: true };
  });

  app.on('will-quit', closeRunwayDb);

  // State database (VERM-175): status, backups and the recovery code path.
  ipcMain.handle(IPC.stateStatus, () => stateCall((s) => s.status()));
  ipcMain.handle(IPC.stateBackupInventory, () => stateCall((s) => s.inventory()));
  ipcMain.handle(IPC.stateRecoveryCandidates, () => stateCall((s) => s.recovery.candidates()));
  ipcMain.handle(IPC.stateRecoveryPreview, (_e, args: { path?: unknown }) =>
    stateCall((s) => {
      if (typeof args?.path !== 'string' || args.path.length === 0) throw new Error('Select a backup to preview');
      return s.recovery.preview(args.path);
    }),
  );
  ipcMain.handle(IPC.stateRecoveryApply, (_e, args: StateRestoreApplyArgs) =>
    stateCall((s) =>
      s.recovery.apply(String(args?.token ?? ''), {
        sha256: String(args?.sha256 ?? ''),
        workspaceIds: Array.isArray(args?.workspaceIds) ? args.workspaceIds.map(String) : [],
        acknowledgeCredentialProblems: args?.acknowledgeCredentialProblems === true,
        acknowledgeQuarantine: args?.acknowledgeQuarantine === true,
      }),
    ),
  );
  ipcMain.handle(IPC.stateRecoveryCancel, () => stateCall(async (s) => (await s.recovery.cancel(), null)));
  ipcMain.handle(IPC.stateRecoverySalvage, (_e, args: { confirmed?: unknown }) =>
    stateCall((s) => s.recovery.salvage({ confirmed: args?.confirmed === true })),
  );
  ipcMain.handle(IPC.stateRecoveryStartNew, (_e, args: { acceptLossOfUnresolvedRecords?: unknown }) =>
    stateCall((s) => s.recovery.startNew({ acceptLossOfUnresolvedRecords: args?.acceptLossOfUnresolvedRecords === true })),
  );

  // Workspaces recovered from another computer's state database (VERM-259,
  // D3): what each holds, checked against this computer, and its confirmation.
  // The credential check is the one a connection makes (binding, then
  // resolution), without the recovery refusal itself.
  const recoveredCredentialCheck = async (doc: WorkspaceDocument): Promise<string | null> =>
    (await credentialBindingRefusal(doc)) ?? (await credentialResolvesHere(doc));
  ipcMain.handle(IPC.recoveredWorkspacesList, async (): Promise<RecoveredWorkspacesResult> => {
    const store = stateStore;
    if (!store) return { ok: false, error: 'The state database is not open.' };
    try {
      // Read in the queue, checked outside it: the credential check reads the workspace listing, which queues too.
      const facts = await store.run(() => recoveredWorkspaceFacts(store.requireJournal('Reading recovered workspaces')));
      return { ok: true, workspaces: await recoveredWorkspaceViews(facts, recoveredCredentialCheck) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle(IPC.recoveredWorkspaceConfirm, async (_e, args: unknown): Promise<ConfirmRecoveredWorkspaceResult> => {
    const store = stateStore;
    if (!store) return { ok: false, code: 'unavailable', error: 'The state database is not open.' };
    const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
    try {
      const r = await confirmRecoveredWorkspace(
        { workspaceId: String(a.workspaceId ?? ''), fingerprint: String(a.fingerprint ?? ''), acknowledgeProblems: a.acknowledgeProblems === true },
        {
          read: (work) => store.run(() => work(store.requireJournal('Reading recovered workspaces'))),
          write: (work) =>
            store.run(() => {
              const db = store.requireJournal('Confirming a recovered workspace');
              return inImmediateTransaction(db, () => work(db));
            }),
          checkCredential: recoveredCredentialCheck,
          now: () => store.clock(),
        },
      );
      // Reads refused before the confirmation are asked again.
      if (r.ok) trackerContext.invalidate();
      return r;
    } catch (err) {
      return { ok: false, code: 'unavailable', error: (err as Error).message };
    }
  });

  ipcMain.handle(IPC.saveDismissal, async (_e, entry: NotThisWeekDismissal): Promise<void> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      const r = await editActiveWorkspace((doc) =>
        entry.workspace === doc.workspaceId
          ? { ...doc, dismissals: { ...doc.dismissals, [dismissalKey(entry.workspace, entry.issueId)]: entry } }
          : 'That dismissal belongs to a workspace other than the active one; it was not saved.',
      );
      if (!r.ok) notifySyncStatus({ kind: 'storage-blocked', message: r.error });
      return;
    }
    if (!articleConfig.setDismissal(entry)) {
      notifySyncStatus({ kind: 'storage-blocked', message: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE });
      return;
    }
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (cfg.youtrackUrl && token) articleConfig.scheduleSave(cfg.youtrackUrl, token);
  });

  ipcMain.handle(IPC.resetBoardConfig, async (_e, projectId: string, workspaceId?: unknown): Promise<void> => {
    if (isDocumentStorage(workspaceStorageMode())) {
      const r = await editActiveWorkspace((doc) => {
        const boards = { ...doc.boards };
        delete boards[projectId];
        return { ...doc, boards };
      }, workspaceId);
      if (!r.ok) notifySyncStatus({ kind: 'storage-blocked', message: r.error });
      return;
    }
    if (!articleConfig.removeBoardConfig(projectId)) {
      notifySyncStatus({ kind: 'storage-blocked', message: articleConfig.ACTIVATION_IN_PROGRESS_MESSAGE });
      return;
    }
    const cfg = await readConfig();
    const token = await loadYtToken(cfg);
    if (cfg.youtrackUrl && token) articleConfig.scheduleSave(cfg.youtrackUrl, token);
  });

  // ─── Eager article load on startup ─────────────────────────────────────────
  // Loads the _vermilian-config article in the background so workspace and board
  // configs from other machines are available as quickly as possible.
  // After load, syncs workspace config to the local file and pushes a refresh
  // event to any open renderer windows.
  void (async () => {
    try {
      // A machine-local computer reads no configuration article (ADR-0015 D12).
      if (workspaceStorageMode() === 'machine-local') return;
      const cfg = await readConfig();
      const token = await loadYtToken(cfg);
      if (!cfg.youtrackUrl || !token) return;

      await articleConfig.load(cfg.youtrackUrl, token);

      // Keep local workspace-config.json in sync with the article.
      const wsFromArticle = articleConfig.getWorkspaceConfig();
      if (wsFromArticle) {
        // A local cache that cannot be written must not hide the shared layout (VERM-166).
        await writeWorkspaceConfig(wsFromArticle).catch((e: unknown) => {
          console.warn(`[vermilian] the local workspace layout was not updated (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
        });
      }

      // Notify all open renderer windows to refetch workspace + board configs.
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('config:article-synced');
        }
      }
    } catch {
      // Best-effort — article may be unavailable (offline, no KB access, first run).
    }
  })();
}

// ─── Backup… (VERM-271) ──────────────────────────────────────────────────────
// The open connections the File ▸ Backup… ZIP copies from
// (services/backupArchive.ts), each the one the app itself uses. The state
// database must be ready: a damaged or unavailable one is refused with the
// store's own reason, never copied. A Runway database that was never created
// is recorded in the backup as absent rather than created here.

/** Throws, with a reason to show, when the state database cannot be backed up. */
export function backupSources(): BackupSources {
  if (!stateStore) throw new Error('The state database is not open.');
  const state = stateStore.requireJournal('The backup');
  const runwayFile = path.join(app.getPath('userData'), RUNWAY_DB_FILENAME);
  const runway = runwayDb || existsSync(runwayFile) ? openJiraRunwayStore().db : null;
  return { state, runway };
}

// ─── Restore… (VERM-272) ─────────────────────────────────────────────────────
// What File ▸ Restore… replaces through, each used as it is: the state
// store's restore path (VERM-175; keeps a pre-recovery backup) and the Runway
// snapshot import (VERM-51; keeps its automatic pre-import backup and every
// Clear Runway recovery backup). The restore holds ONE exclusive turn of the
// application write gate for its whole apply and any put-back (`exclusive`);
// inside it, the state store's recovery enters only the store's queue
// (withHeldGate) and the Runway import takes no gate, so nothing is acquired
// twice. `checkWritable` is the gate's own lock check for every workspace,
// failing closed: it refuses while an unfinished coordinated operation or
// migration holds a lock, or while the locks cannot be read. Throws, with a
// reason to show, when the state database is not open.

export function restorePorts(): Omit<RestoreDeps, 'beforeStep' | 'afterReplace'> {
  if (!stateStore) throw new Error('The state database is not open, so nothing can be restored.');
  const store = stateStore;
  const dataDir = app.getPath('userData');
  const backupDir = path.join(dataDir, RUNWAY_BACKUP_DIRNAME);
  // Inside the restore's gate turn the recovery enters only the store's queue
  // (StateStore.withHeldGate): the gate is never taken twice (VERM-272).
  const held = <T>(work: () => Promise<T>): Promise<T> => (applicationWriteGate.inside() ? store.withHeldGate(work) : work());
  return {
    dataDir,
    state: {
      preview: (p) => held(() => store.recovery.preview(p)),
      apply: (token, confirmation) => held(() => store.recovery.apply(token, confirmation)),
      cancel: () => held(() => store.recovery.cancel()),
    },
    replaceRunway: async (snapshot) => {
      // Only ever called inside the restore's gate turn, which it does not take again.
      if (!applicationWriteGate.inside()) throw new Error('The Runway data is replaced only inside the restore. Nothing was changed.');
      const { db } = openJiraRunwayStore();
      const protectedBackups = createRunwayClearRecoveryStore(dataDir, backupDir).protectedBackups();
      return replaceRunwayData(db, snapshot, {
        stagingDir: path.join(dataDir, RESTORE_STAGING_DIRNAME, 'runway'),
        backupDir,
        pruneBackups: (dir, keep, protect) => pruneRunwayBackups(dir, keep, [...(typeof protect === 'string' ? [protect] : protect ?? []), ...protectedBackups]),
      });
    },
    exclusive: (work) => applicationWriteGate.exclusive(work),
    holdState: () => store.holdOthers(),
    // The gate's own lock check: in its turn when called outside one, without taking it again inside the restore's.
    checkWritable: () => (applicationWriteGate.inside() ? applicationWriteGate.assertWritable('all') : applicationWriteGate.run(() => undefined, 'all')),
  };
}
