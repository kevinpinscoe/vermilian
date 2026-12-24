// Preload bridge: the ONLY channel between renderer and main. Exposes a typed,
// promise-returning facade on window.vermilian via contextBridge. No ipcRenderer
// object is leaked to the renderer, and plaintext secrets never cross this line
// in the renderer→main direction beyond the save calls.

import type { RunwayAddByReferenceArgs } from './shared/runwayAdd';
import type { RunwayLocateArgs } from './shared/runwayLocate';
import type { RunwayImportApplyArgs, RunwayImportIdentifyArgs, RunwayImportMatchArgs } from './shared/runwayImport';
import type { RunwayMarkdownExportArgs } from './shared/runwayMarkdownExport';
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC,
  type VermilianAPI,
  type ConfigSyncStatus,
  type TestYouTrackArgs,
  type TestClaudeArgs,
  type TestJiraArgs,
  type ContowerWorkArgs,
  type GetWorklogTypesArgs,
  type GetIssuesArgs,
  type SearchIssuesArgs,
  type PatchIssueArgs,
  type DailyReviewGetArgs,
  type RunwayGetArgs,
  type RunwayUpdateArgs,
  type RunwayListArgs,
  type RunwayImportConfirmArgs,
  type StateRestoreApplyArgs,
  type RunwayItemsAddIssueArgs,
  type RunwayItemsAddIssueAtNumberArgs,
  type RunwayItemsAddStructuralArgs,
  type RunwayItemsItemArgs,
  type RunwayClearArgs,
  type RunwayClearRestoreArgs,
  type RunwayItemsListArgs,
  RunwayItemsResolveArgs,
  OpenTrackerIssueArgs,
  type YouTrackPriorityOrdersArgs,
  type JiraPriorityOrdersArgs,
  type RunwayItemsMoveArgs,
  type RunwayItemsAddIssueAboveArgs,
  type RunwayItemsMoveAboveArgs,
  type RunwayItemsMoveToNumberArgs,
  type MoveIssueArgs,
  type CreateIssueArgs,
  type CreateFieldOptionsArgs,
  type ProjectFieldValuesArgs,
  type AiCreateTaskArgs,
  type StandupGenerateArgs,
  type StandupSaveArgs,
  type TimerCheckpointData,
  type UncertainWorklogAction,
  type HeldWorklogAction,
  type GetRecommendationArgs,
  type PostRecommendationAuditArgs,
  type GetWorkspaceJiraIssuesArgs,
  type GetWorkspaceJiraRecentlyUpdatedArgs,
  type GetWorkspaceJiraIssueDetailArgs,
  type SearchWorkspaceJiraIssuesArgs,
} from './shared/ipc';
import type { QuitChoice, UnsavedQuitRequest, UnsavedState } from './shared/quitGuard';
import type { JiraProfile } from './shared/jiraProfile';
import type { WorkspaceDocument } from './shared/workspaceSchema';
import type { WorkspaceMigrationOptions } from './shared/workspaceMigration';
import type { CredentialSourceConfig } from './shared/credentialRefs';
import type { OpenBaoConnection, OpenBaoScope } from './shared/openbao';
import type { VermilianConfig } from './shared/workspace';

const api: VermilianAPI = {
  getConfig: () => ipcRenderer.invoke(IPC.getConfig),
  saveConfig: (patch, entries) => ipcRenderer.invoke(IPC.saveConfig, patch, entries),
  getSettingsDamage: () => ipcRenderer.invoke(IPC.getSettingsDamage),
  recoverSettings: (action, confirmed) => ipcRenderer.invoke(IPC.recoverSettings, action, confirmed),
  onSettingsDamageChanged: (callback: () => void) => {
    ipcRenderer.removeAllListeners('settings:damage-changed');
    ipcRenderer.on('settings:damage-changed', () => callback());
  },
  credentialStatus: () => ipcRenderer.invoke(IPC.credentialStatus),
  encryptPlaintextCredentials: () => ipcRenderer.invoke(IPC.encryptPlaintextCredentials),
  saveYouTrackToken: (token: string) => ipcRenderer.invoke(IPC.saveYouTrackToken, token),
  saveClaudeKey: (key: string) => ipcRenderer.invoke(IPC.saveClaudeKey, key),
  testYouTrack: (args: TestYouTrackArgs) => ipcRenderer.invoke(IPC.testYouTrack, args),
  getWorklogTypes: (args: GetWorklogTypesArgs) => ipcRenderer.invoke(IPC.getWorklogTypes, args),
  testClaude: (args: TestClaudeArgs) => ipcRenderer.invoke(IPC.testClaude, args),
  getJiraProfile: () => ipcRenderer.invoke(IPC.getJiraProfile),
  saveJiraProfile: (profile: Partial<JiraProfile>) => ipcRenderer.invoke(IPC.saveJiraProfile, profile),
  saveJiraToken: (token: string) => ipcRenderer.invoke(IPC.saveJiraToken, token),
  testJira: (args: TestJiraArgs) => ipcRenderer.invoke(IPC.testJira, args),
  contowerHealth: (args?: { socketPath: string }) => ipcRenderer.invoke(IPC.contowerHealth, args),
  contowerWork: (args: ContowerWorkArgs) => ipcRenderer.invoke(IPC.contowerWork, args),
  listMyJiraIssues: () => ipcRenderer.invoke(IPC.listMyJiraIssues),
  aiCreateTask: (args: AiCreateTaskArgs) => ipcRenderer.invoke(IPC.aiCreateTask, args),
  standupGenerate: (args: StandupGenerateArgs) => ipcRenderer.invoke(IPC.standupGenerate, args),
  standupSave: (args: StandupSaveArgs) => ipcRenderer.invoke(IPC.standupSave, args),
  timerCheckpoint: (data: TimerCheckpointData) => ipcRenderer.invoke(IPC.timerCheckpoint, data),
  timerClearCheckpoint: () => ipcRenderer.invoke(IPC.timerClearCheckpoint),
  timerStopAndLog: (data: TimerCheckpointData, minutes: number) => ipcRenderer.invoke(IPC.timerStopAndLog, data, minutes),
  timerRecover: () => ipcRenderer.invoke(IPC.timerRecover),
  timerResolveUncertain: (id: string, action: UncertainWorklogAction) =>
    ipcRenderer.invoke(IPC.timerResolveUncertain, id, action),
  timerResolveHeld: (id: string, action: HeldWorklogAction) => ipcRenderer.invoke(IPC.timerResolveHeld, id, action),
  timerSetQuitProtection: (active: boolean) =>
    ipcRenderer.invoke(IPC.timerSetQuitProtection, active),
  timerProceedQuit: () => ipcRenderer.invoke(IPC.timerProceedQuit),
  onQuitRequested: (callback: () => void) => {
    ipcRenderer.removeAllListeners('timer:quit-requested');
    ipcRenderer.on('timer:quit-requested', () => callback());
  },
  quitSetUnsavedState: (state: UnsavedState, queryId?: number) => ipcRenderer.invoke(IPC.quitSetUnsavedState, state, queryId),
  onUnsavedQuery: (callback: (queryId: number) => void) => {
    unsavedQueryAnswerer = callback;
  },
  quitProceed: (choice: QuitChoice) => ipcRenderer.invoke(IPC.quitProceed, choice),
  onUnsavedQuitRequested: (callback: (request: UnsavedQuitRequest) => void) => {
    ipcRenderer.removeAllListeners('quit:unsaved-requested');
    ipcRenderer.on('quit:unsaved-requested', (_e, request: UnsavedQuitRequest) => callback(request));
  },
  onConfigSynced: (callback: () => void) => {
    ipcRenderer.removeAllListeners('config:article-synced');
    ipcRenderer.on('config:article-synced', () => callback());
  },
  onSyncStatus: (callback: (status: ConfigSyncStatus) => void) => {
    ipcRenderer.removeAllListeners('config:sync-status');
    ipcRenderer.on('config:sync-status', (_e, status: ConfigSyncStatus) => callback(status));
  },
  getBoardConfig: (projectId: string, workspaceId?: string) => ipcRenderer.invoke(IPC.getBoardConfig, projectId, workspaceId),
  saveBoardConfig: (config: unknown, base: unknown, workspaceId?: string) => ipcRenderer.invoke(IPC.saveBoardConfig, config, base, workspaceId),
  resetBoardConfig: (projectId: string, workspaceId?: string) => ipcRenderer.invoke(IPC.resetBoardConfig, projectId, workspaceId),
  getDismissals: () => ipcRenderer.invoke(IPC.getDismissals),
  saveDismissal: (entry: unknown) => ipcRenderer.invoke(IPC.saveDismissal, entry),
  runwayGet: (args: RunwayGetArgs) => ipcRenderer.invoke(IPC.runwayGet, args),
  runwayUpdate: (args: RunwayUpdateArgs) => ipcRenderer.invoke(IPC.runwayUpdate, args),
  runwayList: (args: RunwayListArgs) => ipcRenderer.invoke(IPC.runwayList, args),
  runwayExportSnapshot: () => ipcRenderer.invoke(IPC.runwayExportSnapshot),
  runwayImportPreview: () => ipcRenderer.invoke(IPC.runwayImportPreview),
  runwayImportConfirm: (args: RunwayImportConfirmArgs) => ipcRenderer.invoke(IPC.runwayImportConfirm, args),
  runwayImportCancel: (args: RunwayImportConfirmArgs) => ipcRenderer.invoke(IPC.runwayImportCancel, args),
  stateStatus: () => ipcRenderer.invoke(IPC.stateStatus),
  stateBackupInventory: () => ipcRenderer.invoke(IPC.stateBackupInventory),
  stateRecoveryCandidates: () => ipcRenderer.invoke(IPC.stateRecoveryCandidates),
  stateRecoveryPreview: (args: { path: string }) => ipcRenderer.invoke(IPC.stateRecoveryPreview, args),
  stateRecoveryApply: (args: StateRestoreApplyArgs) => ipcRenderer.invoke(IPC.stateRecoveryApply, args),
  stateRecoveryCancel: () => ipcRenderer.invoke(IPC.stateRecoveryCancel),
  stateRecoverySalvage: (args: { confirmed: boolean }) => ipcRenderer.invoke(IPC.stateRecoverySalvage, args),
  stateRecoveryStartNew: (args: { acceptLossOfUnresolvedRecords: boolean }) => ipcRenderer.invoke(IPC.stateRecoveryStartNew, args),
  runwayItemsList: (args: RunwayItemsListArgs) => ipcRenderer.invoke(IPC.runwayItemsList, args),
  runwayItemsAddIssue: (args: RunwayItemsAddIssueArgs) => ipcRenderer.invoke(IPC.runwayItemsAddIssue, args),
  runwayItemsAddIssueAtNumber: (args: RunwayItemsAddIssueAtNumberArgs) =>
    ipcRenderer.invoke(IPC.runwayItemsAddIssueAtNumber, args),
  runwayItemsAddSection: (args: RunwayItemsAddStructuralArgs) => ipcRenderer.invoke(IPC.runwayItemsAddSection, args),
  runwayItemsAddNote: (args: RunwayItemsAddStructuralArgs) => ipcRenderer.invoke(IPC.runwayItemsAddNote, args),
  runwayItemsRemove: (args: RunwayItemsItemArgs) => ipcRenderer.invoke(IPC.runwayItemsRemove, args),
  runwayItemsMove: (args: RunwayItemsMoveArgs) => ipcRenderer.invoke(IPC.runwayItemsMove, args),
  runwayItemsAddIssueAbove: (args: RunwayItemsAddIssueAboveArgs) => ipcRenderer.invoke(IPC.runwayItemsAddIssueAbove, args),
  runwayItemsMoveAbove: (args: RunwayItemsMoveAboveArgs) => ipcRenderer.invoke(IPC.runwayItemsMoveAbove, args),
  runwayItemsMoveToNumber: (args: RunwayItemsMoveToNumberArgs) => ipcRenderer.invoke(IPC.runwayItemsMoveToNumber, args),
  runwayItemsMoveUp: (args: RunwayItemsItemArgs) => ipcRenderer.invoke(IPC.runwayItemsMoveUp, args),
  runwayItemsMoveDown: (args: RunwayItemsItemArgs) => ipcRenderer.invoke(IPC.runwayItemsMoveDown, args),
  runwayClear: (args: RunwayClearArgs) => ipcRenderer.invoke(IPC.runwayClear, args),
  runwayClearRecovery: (args: RunwayItemsListArgs) => ipcRenderer.invoke(IPC.runwayClearRecovery, args),
  runwayClearRestore: (args: RunwayClearRestoreArgs) => ipcRenderer.invoke(IPC.runwayClearRestore, args),
  runwayClearDismiss: (args: RunwayItemsListArgs) => ipcRenderer.invoke(IPC.runwayClearDismiss, args),
  runwayLocate: (args: RunwayLocateArgs) => ipcRenderer.invoke(IPC.runwayLocate, args),
  runwayItemsResolve: (args: RunwayItemsResolveArgs) => ipcRenderer.invoke(IPC.runwayItemsResolve, args),
  youtrackPriorityOrders: (args: YouTrackPriorityOrdersArgs) => ipcRenderer.invoke(IPC.youtrackPriorityOrders, args),
  workspaceLinkTypes: (workspaceId: string) => ipcRenderer.invoke(IPC.workspaceLinkTypes, workspaceId),
  jiraPriorityOrders: (args: JiraPriorityOrdersArgs) => ipcRenderer.invoke(IPC.jiraPriorityOrders, args),
  runwayItemsAddByReference: (args: RunwayAddByReferenceArgs) => ipcRenderer.invoke(IPC.runwayItemsAddByReference, args),
  runwayImportMatch: (args: RunwayImportMatchArgs) => ipcRenderer.invoke(IPC.runwayImportMatch, args),
  runwayImportIdentify: (args: RunwayImportIdentifyArgs) => ipcRenderer.invoke(IPC.runwayImportIdentify, args),
  runwayMarkdownOpen: () => ipcRenderer.invoke(IPC.runwayMarkdownOpen),
  runwayMarkdownApply: (args: RunwayImportApplyArgs) => ipcRenderer.invoke(IPC.runwayMarkdownApply, args),
  runwayMarkdownExport: (args: RunwayMarkdownExportArgs) => ipcRenderer.invoke(IPC.runwayMarkdownExport, args),
  pickFolder: () => ipcRenderer.invoke(IPC.pickFolder),
  openUserData: () => ipcRenderer.invoke(IPC.openUserData),
  getProjects: () => ipcRenderer.invoke(IPC.getProjects),
  getWorkspaceConfig: () => ipcRenderer.invoke(IPC.getWorkspaceConfig),
  saveWorkspaceConfig: (config: VermilianConfig, base: unknown) =>
    ipcRenderer.invoke(IPC.saveWorkspaceConfig, config, base),
  deleteWorkspace: (workspaceId: string, destinationId: string | null) =>
    ipcRenderer.invoke(IPC.deleteWorkspace, workspaceId, destinationId),
  getActiveWorkspace: () => ipcRenderer.invoke(IPC.getActiveWorkspace),
  setActiveWorkspace: (workspaceId: string) => ipcRenderer.invoke(IPC.setActiveWorkspace, workspaceId),
  forceResyncWorkspaceConfig: () => ipcRenderer.invoke(IPC.forceResyncWorkspaceConfig),
  getIssues: (args: GetIssuesArgs) => ipcRenderer.invoke(IPC.getIssues, args),
  searchIssues: (args: SearchIssuesArgs) => ipcRenderer.invoke(IPC.searchIssues, args),
  getMasterPlan: (workspaceId?: string) => ipcRenderer.invoke(IPC.getMasterPlan, workspaceId),
  openExternalUrl: (url: string) => ipcRenderer.invoke(IPC.openExternalUrl, url),
  getIssueDetail: (issueId: string, context?: string) => ipcRenderer.invoke(IPC.getIssueDetail, issueId, context),
  getTrackerContext: () => ipcRenderer.invoke(IPC.getTrackerContext),
  openTrackerIssue: (args: OpenTrackerIssueArgs) => ipcRenderer.invoke(IPC.openTrackerIssue, args),
  onTrackerContextChanged: (callback: (id: string) => void) => {
    ipcRenderer.removeAllListeners('tracker:context-changed');
    ipcRenderer.on('tracker:context-changed', (_e, id: string) => callback(id));
  },
  patchIssue: (args: PatchIssueArgs) => ipcRenderer.invoke(IPC.patchIssue, args),
  createIssue: (args: CreateIssueArgs) => ipcRenderer.invoke(IPC.createIssue, args),
  getCreateFieldOptions: (args: CreateFieldOptionsArgs) => ipcRenderer.invoke(IPC.getCreateFieldOptions, args),
  getProjectFieldValues: (args: ProjectFieldValuesArgs) => ipcRenderer.invoke(IPC.getProjectFieldValues, args),
  deleteIssue: (issueId: string) => ipcRenderer.invoke(IPC.deleteIssue, issueId),
  moveIssue: (args: MoveIssueArgs) => ipcRenderer.invoke(IPC.moveIssue, args),
  quitApp: () => ipcRenderer.invoke(IPC.quitApp),
  runtimePlatform: { os: process.platform, arch: process.arch },
  getRecommendation: (args: GetRecommendationArgs) => ipcRenderer.invoke(IPC.getRecommendation, args),
  postRecommendationAudit: (args: PostRecommendationAuditArgs) =>
    ipcRenderer.invoke(IPC.postRecommendationAudit, args),
  dailyReviewGet: (args: DailyReviewGetArgs) => ipcRenderer.invoke(IPC.dailyReviewGet, args),
  debugGetPostedComments: () => ipcRenderer.invoke('e2e:getPostedComments'),
  debugGetPostedWorklogs: () => ipcRenderer.invoke('e2e:getPostedWorklogs'),
  // VERM-106: only in an e2e build; a release package has neither method.
  ...(__VERMILIAN_E2E_BUILD__
    ? {
        debugGetProcessLaunches: () => ipcRenderer.invoke('e2e:getProcessLaunches'),
        debugRenameField: (field: string, newName: string | null) => ipcRenderer.invoke('e2e:renameField', field, newName),
        debugAffectedHostDecoy: (value: string | null) => ipcRenderer.invoke('e2e:affectedHostDecoy', value),
        debugGetRequiredTokenReads: () => ipcRenderer.invoke('e2e:getRequiredTokenReads'),
        debugGetConfigArticleReads: () => ipcRenderer.invoke('e2e:getConfigArticleReads'),
        debugGetContowerCalls: () => ipcRenderer.invoke('e2e:getContowerCalls'),
        debugGetIssueWrites: () => ipcRenderer.invoke('e2e:getIssueWrites'),
        debugImportAssociation: (workspaceId: string, projectIds: string[]) => ipcRenderer.invoke('e2e:importAssociation', workspaceId, projectIds),
        debugImportAssociationAwaiting: () => ipcRenderer.invoke('e2e:importAssociationAwaiting'),
        debugImportAssociationDecide: (operationId: string, action: 'complete' | 'discard' | 'leave') => ipcRenderer.invoke('e2e:importAssociationDecide', operationId, action),
        debugGetTicketReads: () => ipcRenderer.invoke('e2e:getTicketReads'),
        debugGetAttributedTicketReads: () => ipcRenderer.invoke('e2e:getAttributedTicketReads'),
        debugHeldTicketReads: () => ipcRenderer.invoke('e2e:heldTicketReads'),
        debugReleaseTicketReads: () => ipcRenderer.invoke('e2e:releaseTicketReads'),
        debugSetTicketFaults: (map: Record<string, number | string> | null) => ipcRenderer.invoke('e2e:setTicketFaults', map),
      }
    : {}),
  debugRenameProject: (shortName: string, name: string) => ipcRenderer.invoke('e2e:renameProject', shortName, name),
  debugSetUnreadableIssues: (keys: string[]) => ipcRenderer.invoke('e2e:setUnreadableIssues', keys),
  listWorkspaceArticles: () => ipcRenderer.invoke(IPC.listWorkspaceArticles),
  readWorkspaceArticle: (workspaceId: string) => ipcRenderer.invoke(IPC.readWorkspaceArticle, workspaceId),
  createWorkspaceArticle: (doc: WorkspaceDocument) => ipcRenderer.invoke(IPC.createWorkspaceArticle, doc),
  updateWorkspaceArticle: (base: WorkspaceDocument, edited: WorkspaceDocument) =>
    ipcRenderer.invoke(IPC.updateWorkspaceArticle, base, edited),
  debugGetWorkspaceArticles: () => ipcRenderer.invoke('e2e:getWorkspaceArticles'),
  debugWriteWorkspaceArticle: (articleId: string, content: string) =>
    ipcRenderer.invoke('e2e:writeWorkspaceArticle', articleId, content),
  planWorkspaceMigration: (options?: WorkspaceMigrationOptions) => ipcRenderer.invoke(IPC.planWorkspaceMigration, options),
  getStorageStatus: () => ipcRenderer.invoke(IPC.getStorageStatus),
  activateWorkspaceStorage: (args: { confirmed: boolean; jiraWorkspaceName?: string | null }) =>
    ipcRenderer.invoke(IPC.activateWorkspaceStorage, args),
  previewWorkspaceMove: () => ipcRenderer.invoke(IPC.previewWorkspaceMove),
  applyWorkspaceMove: (request) => ipcRenderer.invoke(IPC.applyWorkspaceMove, request),
  getWorkspaceMoveRecovery: () => ipcRenderer.invoke(IPC.getWorkspaceMoveRecovery),
  decideWorkspaceMoveRecovery: (operationId, action) => ipcRenderer.invoke(IPC.decideWorkspaceMoveRecovery, operationId, action),
  returnToLegacyStorage: (args: { confirmed: boolean }) => ipcRenderer.invoke(IPC.returnToLegacyStorage, args),
  enableSharedMembership: (args: { confirmed: boolean }) => ipcRenderer.invoke(IPC.enableSharedMembership, args),
  disableSharedMembership: (args: { confirmed: boolean }) => ipcRenderer.invoke(IPC.disableSharedMembership, args),
  listCredentialRefs: () => ipcRenderer.invoke(IPC.listCredentialRefs),
  setCredentialRefSources: (credentialRef: string, sources: CredentialSourceConfig) =>
    ipcRenderer.invoke(IPC.setCredentialRefSources, credentialRef, sources),
  saveCredentialRefSecret: (credentialRef: string, value: string) =>
    ipcRenderer.invoke(IPC.saveCredentialRefSecret, credentialRef, value),
  clearCredentialRefSecret: (credentialRef: string) => ipcRenderer.invoke(IPC.clearCredentialRefSecret, credentialRef),
  checkWorkspaceCredential: (workspaceId: string, credentialRef: string | null) =>
    ipcRenderer.invoke(IPC.checkWorkspaceCredential, workspaceId, credentialRef),
  getCredentialRefStatus: (credentialRef: string) => ipcRenderer.invoke(IPC.getCredentialRefStatus, credentialRef),
  openbaoGetState: (scope: OpenBaoScope) => ipcRenderer.invoke(IPC.openbaoGetState, scope),
  openbaoSaveConnection: (scope: OpenBaoScope, connection: OpenBaoConnection) =>
    ipcRenderer.invoke(IPC.openbaoSaveConnection, scope, connection),
  openbaoTest: (scope: OpenBaoScope) => ipcRenderer.invoke(IPC.openbaoTest, scope),
  openbaoMigrate: (scope: OpenBaoScope, credentialRefs: string[]) => ipcRenderer.invoke(IPC.openbaoMigrate, scope, credentialRefs),
  openbaoSaveSecret: (scope: OpenBaoScope, credentialRef: string, value: string) =>
    ipcRenderer.invoke(IPC.openbaoSaveSecret, scope, credentialRef, value),
  openbaoDeleteSecret: (scope: OpenBaoScope, credentialRef: string, args: { confirmed: boolean }) =>
    ipcRenderer.invoke(IPC.openbaoDeleteSecret, scope, credentialRef, args),
  openbaoDeactivate: (scope: OpenBaoScope, credentialRef: string) => ipcRenderer.invoke(IPC.openbaoDeactivate, scope, credentialRef),
  openbaoCleanupOriginal: (scope: OpenBaoScope, credentialRef: string, args: { confirmed: boolean }) =>
    ipcRenderer.invoke(IPC.openbaoCleanupOriginal, scope, credentialRef, args),
  listWorkspaceJiraProjects: (workspaceId: string) => ipcRenderer.invoke(IPC.listWorkspaceJiraProjects, workspaceId),
  listWorkspaceJiraStatuses: (workspaceId: string) => ipcRenderer.invoke(IPC.listWorkspaceJiraStatuses, workspaceId),
  getWorkspaceJiraIssues: (args: GetWorkspaceJiraIssuesArgs) => ipcRenderer.invoke(IPC.getWorkspaceJiraIssues, args),
  getWorkspaceJiraRecentlyUpdated: (args: GetWorkspaceJiraRecentlyUpdatedArgs) =>
    ipcRenderer.invoke(IPC.getWorkspaceJiraRecentlyUpdated, args),
  getWorkspaceJiraIssueDetail: (args: GetWorkspaceJiraIssueDetailArgs) =>
    ipcRenderer.invoke(IPC.getWorkspaceJiraIssueDetail, args),
  listWorkspaceJiraBoards: (workspaceId: string) => ipcRenderer.invoke(IPC.listWorkspaceJiraBoards, workspaceId),
  searchWorkspaceJiraIssues: (args: SearchWorkspaceJiraIssuesArgs) =>
    ipcRenderer.invoke(IPC.searchWorkspaceJiraIssues, args),
  getWorkspaceJiraMyAccountId: (workspaceId: string) =>
    ipcRenderer.invoke(IPC.getWorkspaceJiraMyAccountId, workspaceId),
  debugGetMigrationSources: () => ipcRenderer.invoke('e2e:getMigrationSources'),
  debugWriteConfigArticle: (content: string) => ipcRenderer.invoke('e2e:writeConfigArticle', content),
  debugFailConfigWrites: (n: number) => ipcRenderer.invoke('e2e:failConfigWrites', n),
  debugFailWorkspaceWrites: (n: number) => ipcRenderer.invoke('e2e:failWorkspaceWrites', n),
  debugHideWorkspaceFromListing: (workspaceId: string, ms: number) =>
    ipcRenderer.invoke('e2e:hideWorkspaceFromListing', workspaceId, ms),
  debugJiraChange: (change: unknown) => ipcRenderer.invoke('e2e:jiraChange', change),
  debugGetJiraCalls: () => ipcRenderer.invoke('e2e:jiraCalls'),
  debugSetJiraSearchDelay: (ms: number) => ipcRenderer.invoke('e2e:jiraSearchDelay', ms),
  debugSetJiraGetIssueDelay: (ms: number) => ipcRenderer.invoke('e2e:jiraGetIssueDelay', ms),
  debugGetClaudeCalls: () => ipcRenderer.invoke('e2e:claudeCalls'),
  debugGetStandupQueries: () => ipcRenderer.invoke('e2e:standupQueries'),
  debugGetStandupCredentialRefs: () => ipcRenderer.invoke('e2e:standupCredentialRefs'),
  debugGetArticleFetches: () => ipcRenderer.invoke('e2e:articleFetches'),
  debugSetArticleDelay: (ms: number) => ipcRenderer.invoke('e2e:articleDelay', ms),
  debugSetStandupDelay: (ms: number, project?: string) => ipcRenderer.invoke('e2e:standupDelay', ms, project),
  debugSetArticle: (articleId: string, value: unknown) => ipcRenderer.invoke('e2e:setArticle', articleId, value),
  debugGetCreateRequests: () => ipcRenderer.invoke('e2e:createRequests'),
  debugGetFieldMetadataRequests: () => ipcRenderer.invoke('e2e:fieldMetadataRequests'),
  debugSetClaudeExtractDelay: (ms: number) => ipcRenderer.invoke('e2e:claudeExtractDelay', ms),
  debugSetNextCreateError: (message: string | null) => ipcRenderer.invoke('e2e:nextCreateError', message),
  debugSetFieldMetadataDelay: (ms: number, project?: string) => ipcRenderer.invoke('e2e:fieldMetadataDelay', ms, project),
  debugFailFieldMetadata: (n: number, project?: string) => ipcRenderer.invoke('e2e:failFieldMetadata', n, project),
  debugHoldFieldMetadata: (project: string) => ipcRenderer.invoke('e2e:holdFieldMetadata', project),
  debugReleaseFieldMetadata: () => ipcRenderer.invoke('e2e:releaseFieldMetadata'),
  debugGetPatchRequests: () => ipcRenderer.invoke('e2e:getPatchRequests'),
  debugSetProjectField: (project: string, field: string, values: string[] | null) => ipcRenderer.invoke('e2e:setProjectField', project, field, values),
};

// The main process asks what is unsaved before it closes or quits (VERM-230).
// Listened for from the first moment of the page, so a question asked before
// the app has mounted its guard is still answered: with no state, which tells
// the main process to go on with the report it already holds.
let unsavedQueryAnswerer: ((queryId: number) => void) | null = null;
ipcRenderer.on('quit:unsaved-query', (_e, queryId: number) => {
  if (unsavedQueryAnswerer) unsavedQueryAnswerer(queryId);
  else void ipcRenderer.invoke(IPC.quitSetUnsavedState, null, queryId);
});

contextBridge.exposeInMainWorld('vermilian', api);
