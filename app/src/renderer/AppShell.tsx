import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { standupAvailability } from '../shared/standup';
import { useWorkspaceAi } from './features/workspace-nav/useWorkspaceAi';
import { Text, Button, Tooltip, IconButton } from '@vibe/core';
import { Sun, Settings, CheckList } from '@vibe/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { WorkspaceNav } from './features/workspace-nav/WorkspaceNav';
import { PriorityDesk } from './features/priority-desk/PriorityDesk';
import { ProjectBoard } from './features/project-board/ProjectBoard';
import { CONFIG_QUERY_KEY } from './features/settings/api';
import { WorkspaceBoard } from './features/workspace-board/WorkspaceBoard';
import { TaskDetailPanel } from './features/task-detail/TaskDetailPanel';
import { CreateTaskModal } from './features/create-task/CreateTaskModal';
import { AiCreateModal } from './features/create-task/AiCreateModal';
import { StandupModal } from './features/standup/StandupModal';
import { DailyReviewModal } from './features/daily-review/DailyReviewModal';
import { UncertainWorklogDialog } from './features/timer/UncertainWorklogDialog';
import { HeldWorklogDialog } from './features/timer/HeldWorklogDialog';
import { StopWithoutLoggingDialog } from './features/timer/StopWithoutLoggingDialog';
import type { HeldWorklog, UncertainWorklog, WorklogRefusalReason } from '../shared/ipc';
import { AboutDialog } from './features/about/AboutDialog';
import { JiraListModal } from './features/jira-list/JiraListModal';
import { FocusOverlay } from './features/timer/FocusOverlay';
import { BreakBanner } from './features/timer/BreakBanner';
import { SearchBar } from './features/search/SearchBar';
import { workspaceSwitchQueue } from './workspaceSwitchQueue';
import { useWorkspaceStore } from './stores/workspace';
import { useTimerStore, getTotalWorkMs, fmtMs } from './stores/timer';
import { useToastStore } from './stores/toast';
import {
  useProjects,
  useWorkspaceConfig,
  useActiveWorkspace,
  projectsUnavailable,
  ACTIVE_WORKSPACE_QUERY_KEY,
  WORKSPACE_CONFIG_QUERY_KEY,
} from './features/workspace-nav/api';
import { JiraProjectsModal } from './features/workspace-nav/JiraProjectsModal';
import { JiraWorkspaceBoard } from './features/jira-board/JiraWorkspaceBoard';
import { JiraPriorityDesk } from './features/jira-board/JiraPriorityDesk';
import { RunwayView } from './features/runway/RunwayView';
import { useRunwayItems } from './features/runway/api';
import { jiraRunwayKeys } from './features/runway/rows';
import { runwayHasTickets } from './features/runway/allTasks';
import { JiraIssueDetailPanel } from './features/jira-board/JiraIssueDetailPanel';
import { jiraProjectKeyOf } from '../shared/jiraBoardIssue';
import type { ActiveBackendContext } from '../shared/activeWorkspace';
import { ProjectsFailureNotice } from './features/tracker-credential/ProjectsFailureNotice';
import type { StandupWindow } from '../shared/config';
import type { BoardIssue } from '../shared/workspace';
import styles from './AppShell.module.css';

interface AppShellProps {
  onOpenSettings: () => void;
}

// ─── Conflict dialog ─────────────────────────────────────────────────────────

interface ConflictInfo {
  currentSummary: string;
  newIssueId: string;
  newReadable: string;
  newSummary: string;
}

function TimerConflictDialog({
  info,
  onStopAndStart,
  onKeep,
}: {
  info: ConflictInfo;
  onStopAndStart: () => void;
  onKeep: () => void;
}) {
  return (
    <div className={styles.dialogOverlay}>
      <div className={styles.dialog}>
        <Text type="text1" weight="bold">Timer already running</Text>
        <Text type="text2">
          A timer is running on "{info.currentSummary}". Stop it and start a new one on
          "{info.newSummary}"?
        </Text>
        <div className={styles.dialogActions}>
          <Button kind="secondary" onClick={onKeep}>Keep current running</Button>
          <Button color="negative" onClick={onStopAndStart}>Stop and start new</Button>
        </div>
      </div>
    </div>
  );
}

// ─── Workspace-switch dialog (VERM-46) ───────────────────────────────────────

function WorkspaceSwitchDialog({
  timerSummary,
  targetName,
  stopping,
  onStop,
  onCancel,
}: {
  timerSummary: string;
  targetName: string;
  stopping: boolean;
  onStop: () => void;
  onCancel: () => void;
}) {
  return (
    <div className={styles.dialogOverlay}>
      <div className={styles.dialog} data-testid="workspace-switch-dialog">
        <Text type="text1" weight="bold">Timer running — switch workspace?</Text>
        <Text type="text2">
          A timer is running on "{timerSummary}". Stop it and log the time before switching to
          "{targetName}", or cancel and stay in this workspace.
        </Text>
        <div className={styles.dialogActions}>
          <Button kind="secondary" onClick={onCancel} disabled={stopping} data-testid="workspace-switch-cancel">
            Cancel
          </Button>
          <Button color="negative" onClick={onStop} loading={stopping} data-testid="workspace-switch-stop">
            Stop timer
          </Button>
        </div>
      </div>
    </div>
  );
}

function backendLabel(b: ActiveBackendContext): string {
  const host = (u: string) => {
    try { return new URL(u).host; } catch { return u; }
  };
  return b.kind === 'youtrack' ? `YouTrack · ${host(b.serverUrl)}` : `Jira · ${host(b.siteUrl)}`;
}

// ─── Quit-protection dialog ───────────────────────────────────────────────────

function QuitDialog({
  summary,
  elapsedMin,
  onKeep,
  onStopAndQuit,
  logging,
}: {
  summary: string;
  elapsedMin: number;
  onKeep: () => void;
  onStopAndQuit: () => void;
  logging: boolean;
}) {
  return (
    <div className={styles.dialogOverlay}>
      <div className={styles.dialog}>
        <Text type="text1" weight="bold">Timer running — quit?</Text>
        <Text type="text2">
          Timer running on "{summary}" — {elapsedMin} min elapsed. Stop the timer before
          quitting?
        </Text>
        <div className={styles.dialogActions}>
          <Button kind="secondary" onClick={onKeep} disabled={logging}>
            Keep working
          </Button>
          <Button color="negative" onClick={onStopAndQuit} loading={logging}>
            Stop timer &amp; quit
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─── AppShell ────────────────────────────────────────────────────────────────

export function AppShell({ onOpenSettings }: AppShellProps) {
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const activeProjectShortName = useWorkspaceStore((s) => s.activeProjectShortName);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const priorityDeskActive = useWorkspaceStore((s) => s.priorityDeskActive);
  const runwayActive = useWorkspaceStore((s) => s.runwayActive);
  const selectedIssueId = useWorkspaceStore((s) => s.selectedIssueId);
  const setSelectedIssue = useWorkspaceStore((s) => s.setSelectedIssue);
  const projects = useProjects();
  const workspaceConfig = useWorkspaceConfig();
  const activeContext = useActiveWorkspace();
  const legacyStorage = activeContext.data?.storage === 'legacy';
  const youtrackCredentialRef = activeContext.data?.backend?.kind === 'youtrack' ? activeContext.data.backend.credentialRef : null;
  const projectsFailure = projects.isError
    ? projectsUnavailable(projects.error, { legacy: legacyStorage, credentialRef: youtrackCredentialRef })
    : null;
  // The same condition that routes the main area to the Jira board/desk.
  const isJiraWorkspace =
    activeContext.data?.backend?.kind === 'jira' && activeContext.data.storage !== 'legacy';
  // The active Jira workspace's chosen project keys, in folder order (VERM-33).
  const activeJiraProjectKeys =
    workspaceConfig.data?.workspaces
      .find((w) => w.id === activeContext.data?.workspaceId)
      ?.folders.slice()
      .sort((a, b) => a.order - b.order)
      .flatMap((f) => f.projectIds) ?? [];
  // The active Jira workspace's chosen boards, in their order (VERM-59).
  const activeJiraBoards = useMemo(
    () => workspaceConfig.data?.workspaces.find((w) => w.id === activeContext.data?.workspaceId)?.jiraBoards ?? [],
    [workspaceConfig.data, activeContext.data?.workspaceId],
  );
  // Status columns the active Jira workspace hides (VERM-60).
  const activeJiraHiddenStatuses = useMemo(
    () => workspaceConfig.data?.workspaces.find((w) => w.id === activeContext.data?.workspaceId)?.jiraHiddenStatuses ?? [],
    [workspaceConfig.data, activeContext.data?.workspaceId],
  );
  const setActiveWorkspaceInStore = useWorkspaceStore((s) => s.setActiveWorkspace);

  const timer = useTimerStore((s) => s.timer);
  const startTimerStore = useTimerStore((s) => s.startTimer);
  const clearTimer = useTimerStore((s) => s.clearTimer);
  const showToast = useToastStore((s) => s.show);
  const queryClient = useQueryClient();

  const [showCreateTask, setShowCreateTask] = useState(false);
  const [showAiCreate, setShowAiCreate] = useState(false);
  const [showStandup, setShowStandup] = useState(false);
  const [showDailyReview, setShowDailyReview] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showJiraList, setShowJiraList] = useState(false);
  const [showJiraProjects, setShowJiraProjects] = useState(false);
  // The Jira issue whose read-only detail panel is open (VERM-35). It shows
  // only while its workspace is the active Jira board and its project is still
  // one of that workspace's, so a switch or a project change closes it.
  const [selectedJiraIssue, setSelectedJiraIssue] = useState<{ workspaceId: string; issueKey: string; runwayItemId?: string } | null>(null);
  // The saved Runway row a YouTrack panel was opened from (VERM-204).
  const [openedFromRunway, setOpenedFromRunway] = useState<{ issueId: string; itemId: string } | null>(null);
  // The active workspace's Runway rows, a local read shared with the Runway
  // view's own query. For Jira they give the Runway keys (VERM-85): a Runway
  // ticket from outside its projects and boards opens too, as the main
  // process admits it (VERM-83). For YouTrack, a workspace with Runway
  // tickets has All tasks even with no projects (VERM-89).
  const activeRunwayItems = useRunwayItems(activeContext.data?.workspaceId ?? null);
  const activeRunwayHasTickets = runwayHasTickets(activeRunwayItems.data?.ok ? activeRunwayItems.data.items : []);
  const activeJiraRunwayKeys = useMemo(
    () => jiraRunwayKeys(activeRunwayItems.data?.ok ? activeRunwayItems.data.items : []),
    [activeRunwayItems.data],
  );
  const openJiraIssueKey =
    selectedJiraIssue &&
    activeContext.data?.backend?.kind === 'jira' &&
    activeContext.data.storage !== 'legacy' &&
    activeContext.data.workspaceId === selectedJiraIssue.workspaceId &&
    // An issue on one of the chosen boards can come from any project; the
    // main process checks its board membership when the panel reads it.
    (activeJiraBoards.length > 0 ||
      activeJiraProjectKeys.includes(jiraProjectKeyOf(selectedJiraIssue.issueKey)) ||
      activeJiraRunwayKeys.includes(selectedJiraIssue.issueKey))
      ? selectedJiraIssue.issueKey
      : null;
  const closeJiraIssue = useCallback(() => setSelectedJiraIssue(null), []);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{ id: string; name: string } | null>(null);
  const [switchStopping, setSwitchStopping] = useState(false);
  const [quitDialog, setQuitDialog] = useState(false);
  const [quitting, setQuitting] = useState(false);
  const [crossBoardDrop, setCrossBoardDrop] = useState<{
    issue: BoardIssue;
    targetProjectId: string;
    targetProjectName: string;
  } | null>(null);
  const [crossBoardMoving, setCrossBoardMoving] = useState(false);
  const [standupWindow, setStandupWindow] = useState<StandupWindow>('48h');

  // Time whose logging Vermilian cannot confirm, put to the user (VERM-168).
  const [uncertain, setUncertain] = useState<UncertainWorklog[]>([]);
  // Time YouTrack refused, held until the user decides (VERM-207).
  const [held, setHeld] = useState<HeldWorklog[]>([]);
  // Stop without logging (VERM-290): asked for, or offered after a refused Stop & log.
  const [stopNoLog, setStopNoLog] = useState<{
    elapsedMs: number;
    refusal: { reason?: WorklogRefusalReason; error: string } | null;
  } | null>(null);
  const [stopNoLogBusy, setStopNoLogBusy] = useState(false);
  const [stopNoLogError, setStopNoLogError] = useState<string | null>(null);

  // Queries
  const config = useQuery({
    queryKey: CONFIG_QUERY_KEY,
    queryFn: () => window.vermilian.getConfig(),
    staleTime: 60_000,
  });

  // AI follows the active workspace's own credential (VERM-47): under legacy
  // storage that is still the Settings key, so nothing changes before VERM-53.
  const workspaceAi = useWorkspaceAi();
  const hasClaudeKey = workspaceAi.available;
  const aiUnavailableReason = workspaceAi.reason;
  // Stand-ups: the active workspace only, and none for Jira in Phase 1 (VERM-48).
  const standup = standupAvailability(activeContext.data?.backend ?? null);
  const dailyNotesFolder = config.data?.dailyNotesFolder ?? '';
  const pomodoro = config.data?.pomodoro ?? { work: 25, shortBreak: 5, longBreak: 15, longBreakEvery: 4 };
  const soundEnabled = config.data?.soundOnBlockEnd ?? true;
  const osNotifications = config.data?.osNotifications ?? true;
  const defaultWorklogType = config.data?.defaultWorklogType ?? 'Development';

  const activeProject = projects.data?.find((p) => p.id === activeProjectId) ?? null;

  // Compute project short names for the "All tasks" workspace board
  const activeWorkspace = workspaceConfig.data?.workspaces.find(
    (w) => w.id === activeWorkspaceId,
  ) ?? workspaceConfig.data?.workspaces[0];
  const workspaceProjectIds = new Set(
    activeWorkspace?.folders.flatMap((f) => f.projectIds) ?? [],
  );
  const workspaceShortNames = (projects.data ?? [])
    .filter((p) => workspaceProjectIds.has(p.id))
    .map((p) => p.shortName);
  const workspaceName = activeWorkspace?.name ?? 'Workspace';

  // ─── Initialise from persisted config ──────────────────────────────────────
  useEffect(() => {
    if (config.data) {
      setStandupWindow(config.data.standupWindow);
    }
  }, [config.data]);

  // ─── Recovery: time a previous run left behind (VERM-168) ───────────────────
  // The main process recovers at most once per run, so this view mounting again
  // (Settings replaces it) logs nothing; it only gets the questions still open.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const report = await window.vermilian.timerRecover();
      if (cancelled) return;
      for (const r of report.logged) {
        showToast('positive', `Logged ${r.minutes} min for '${r.issueReadableId}' from your previous session.`, 6000);
      }
      for (const r of report.refused) {
        showToast(
          'negative',
          `Could not log ${r.minutes} min for '${r.issueReadableId}' from your previous session: ${r.error}. Vermilian will try again next time it starts.`,
          8000,
        );
      }
      setUncertain(report.uncertain);
      setHeld(report.held);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ─── Quit-protection IPC listener ──────────────────────────────────────────
  useEffect(() => {
    window.vermilian.onQuitRequested(() => setQuitDialog(true));
  }, []);

  // ─── Sync quit-protection flag to main process ──────────────────────────────
  useEffect(() => {
    void window.vermilian.timerSetQuitProtection(Boolean(timer));
  }, [timer]);

  // ─── OS notification permission ─────────────────────────────────────────────
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  }, []);

  // ─── Keyboard shortcuts ─────────────────────────────────────────────────────
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.target as HTMLElement).isContentEditable) return;
      // Block shortcuts during focus mode
      if (timer?.phase === 'work') return;
      if ((e.key === 'n' || e.key === 'N') && (activeProject || workspaceShortNames.length > 0)) {
        e.preventDefault();
        setShowCreateTask(true);
      }
      if ((e.key === 'a' || e.key === 'A') && hasClaudeKey && activeProject) {
        e.preventDefault();
        setShowAiCreate(true);
      }
      if ((e.key === 's' || e.key === 'S') && hasClaudeKey) {
        e.preventDefault();
        setShowStandup(true);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [hasClaudeKey, activeProject, timer?.phase]);

  // ─── Checkpoint helper (called by FocusOverlay every 5 s) ───────────────────
  function handleCheckpoint() {
    if (!timer) return;
    void window.vermilian.timerCheckpoint({
      issueId: timer.issueId,
      issueReadableId: timer.issueReadableId,
      summary: timer.summary,
      worklogType: timer.worklogType,
      checkpointWorkMs: getTotalWorkMs(timer),
      startedAt: timer.startedAt,
    }).catch(() => undefined); // a failed save is retried by the next tick
  }

  // ─── Stop and log (shared across all stop paths) ────────────────────────────
  // Resolves true when the timer was stopped and its time logged (or there was
  // no timer); false when the worklog was refused and the timer kept.
  async function stopAndLogResult(): Promise<boolean> {
    if (!timer) return true;
    const minutes = Math.max(1, Math.round(getTotalWorkMs(timer) / 60_000));
    // The main process posts once, marking the checkpoint while the post is in
    // flight, so a crash or a failed clear can never log this time again (VERM-168).
    const result = await window.vermilian.timerStopAndLog(
      {
        issueId: timer.issueId,
        issueReadableId: timer.issueReadableId,
        summary: timer.summary,
        worklogType: timer.worklogType,
        checkpointWorkMs: getTotalWorkMs(timer),
        startedAt: timer.startedAt,
      },
      minutes,
    );
    if (result.status === 'logged') {
      clearTimer();
      showToast('positive', `Logged ${minutes} min to '${timer.issueReadableId}'.`, 4000);
      return true;
    }
    if (result.status === 'uncertain') {
      // The timer has ended; its time is kept until the user says what to do.
      clearTimer();
      setUncertain((u) => [...u.filter((x) => x.id !== result.entry.id), result.entry]);
      return true;
    }
    // Nothing was logged and the timer keeps running. Say why, and offer to
    // stop it without logging (VERM-290), so a project with time tracking off
    // never leaves a timer that cannot be ended.
    openStopWithoutLogging({ reason: result.reason, error: result.error });
    return false;
  }

  async function stopAndLog(): Promise<void> {
    await stopAndLogResult();
  }

  // ─── Stop without logging (VERM-290) ───────────────────────────────────────
  function openStopWithoutLogging(refusal: { reason?: WorklogRefusalReason; error: string } | null = null) {
    const current = useTimerStore.getState().timer;
    if (!current) return;
    setStopNoLogError(null);
    setStopNoLog({ elapsedMs: getTotalWorkMs(current), refusal });
  }

  async function confirmStopWithoutLogging() {
    const current = useTimerStore.getState().timer;
    if (!current) {
      setStopNoLog(null);
      return;
    }
    const workMs = getTotalWorkMs(current);
    setStopNoLogBusy(true);
    const result = await window.vermilian.timerStopWithoutLogging(
      {
        issueId: current.issueId,
        issueReadableId: current.issueReadableId,
        summary: current.summary,
        worklogType: current.worklogType,
        checkpointWorkMs: workMs,
        startedAt: current.startedAt,
      },
      true,
    );
    setStopNoLogBusy(false);
    if (result.status === 'error') {
      setStopNoLogError(result.error);
      return;
    }
    clearTimer();
    setStopNoLog(null);
    showToast(
      'warning',
      `Timer stopped without logging. ${fmtMs(workMs)} (about ${result.minutes} min) on '${current.issueReadableId}' was not sent to YouTrack.`,
      10000,
    );
  }

  // ─── Workspace switching (VERM-46) ─────────────────────────────────────────
  // One active workspace per machine. The choice is stored locally by the main
  // process; the shared configuration article is never written.
  // Quick switches go through one queue, and the newest choice wins (VERM-160).
  function performWorkspaceSwitch(id: string): Promise<boolean> {
    return workspaceSwitchQueue.request(id, {
      send: (target) => window.vermilian.setActiveWorkspace(target),
      apply: async (context) => {
        // A re-check already in flight carries the answer from before the switch;
        // cancel it so it cannot land on top of the user's choice (VERM-123).
        await queryClient.cancelQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY });
        // Back on the workspace already shown: keep what is open in it.
        if (useWorkspaceStore.getState().activeWorkspaceId !== context.workspaceId) {
          setActiveWorkspaceInStore(context.workspaceId);
        }
        queryClient.setQueryData(ACTIVE_WORKSPACE_QUERY_KEY, context);
      },
      fail: (message) => showToast('negative', `Could not switch workspace: ${message}`, 5000),
      recheck: () => void queryClient.invalidateQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY }),
    });
  }

  // A running timer asks first: Stop timer (logs the time, then switches) or
  // Cancel (nothing changes — same workspace, timer still running).
  async function requestWorkspaceSwitch(id: string): Promise<boolean> {
    // Already there means the newest choice, not what is still on screen.
    if (id === (workspaceSwitchQueue.target() ?? useWorkspaceStore.getState().activeWorkspaceId)) return true;
    if (timer) {
      const name = workspaceConfig.data?.workspaces.find((w) => w.id === id)?.name ?? 'the other workspace';
      setPendingSwitch({ id, name });
      return false;
    }
    return performWorkspaceSwitch(id);
  }

  async function handleSwitchStopTimer() {
    if (!pendingSwitch) return;
    setSwitchStopping(true);
    const stopped = await stopAndLogResult();
    setSwitchStopping(false);
    const target = pendingSwitch;
    setPendingSwitch(null);
    // A refused worklog keeps the timer, so the switch does not happen.
    if (stopped) await performWorkspaceSwitch(target.id);
  }

  // ─── Start timer ───────────────────────────────────────────────────────────
  function handleStartTimer(issueId: string, idReadable: string, summary: string) {
    if (timer) {
      if (timer.issueId === issueId) return; // already running for this task
      setConflict({
        currentSummary: timer.summary,
        newIssueId: issueId,
        newReadable: idReadable,
        newSummary: summary,
      });
      return;
    }
    startTimerStore(issueId, idReadable, summary, 'pomodoro', defaultWorklogType);
  }

  // ─── Quit dialog handlers ───────────────────────────────────────────────────
  async function handleStopAndQuit() {
    setQuitting(true);
    await stopAndLog();
    setQuitting(false);
    setQuitDialog(false);
    await window.vermilian.timerProceedQuit();
  }

  // ─── Standup config persist ─────────────────────────────────────────────────
  async function handleWindowChange(win: StandupWindow) {
    setStandupWindow(win);
    await window.vermilian.saveConfig({ standupWindow: win });
  }

  async function handleCrossBoardConfirm() {
    if (!crossBoardDrop) return;
    setCrossBoardMoving(true);
    const result = await window.vermilian.moveIssue({
      issueId: crossBoardDrop.issue.id,
      targetProjectId: crossBoardDrop.targetProjectId,
    });
    setCrossBoardMoving(false);
    if (result.ok) {
      showToast('positive', `Moved '${crossBoardDrop.issue.idReadable}' to '${crossBoardDrop.targetProjectName}'.`);
      // Invalidate the source board so the issue disappears
      if (activeProjectShortName) {
        void queryClient.invalidateQueries({ queryKey: ['youtrack', 'issues', activeProjectShortName] });
      }
    } else {
      showToast('negative', result.error ?? 'Move failed');
    }
    setCrossBoardDrop(null);
  }

  const isBreak = timer?.phase === 'short-break' || timer?.phase === 'long-break';

  return (
    <div className={styles.shell}>
      {/* Global top bar */}
      <div className={styles.topBar}>
        <span className={styles.topBarTagline}>
          Validate Estimates, Requirements, and Milestones; Identify, Log Issues, Assign Next steps
        </span>
        <SearchBar
          scope={isJiraWorkspace && activeContext.data
            ? { kind: 'jira', workspaceId: activeContext.data.workspaceId }
            : { kind: 'youtrack', projectShortNames: activeProjectShortName ? [activeProjectShortName] : workspaceShortNames }}
          scopeLabel={isJiraWorkspace ? (activeContext.data?.workspaceName ?? workspaceName) : (activeProject?.name ?? workspaceName)}
          onSelectIssue={(issue) =>
            isJiraWorkspace && activeContext.data
              ? setSelectedJiraIssue({ workspaceId: activeContext.data.workspaceId, issueKey: issue.idReadable })
              : setSelectedIssue(issue.id)}
        />
        <div className={styles.topBarSpacer} />
        {activeContext.data?.backend && (
          <span
            className={styles.version}
            data-testid="workspace-backend"
            data-backend-kind={activeContext.data.backend.kind}
            title="Active workspace backend"
          >
            {backendLabel(activeContext.data.backend)}
          </span>
        )}
        {/* The version opens About (VERM-197); like Settings, it depends on no remote data. */}
        <button
          type="button"
          className={`${styles.version} ${styles.versionButton}`}
          data-testid="topbar-about-btn"
          title="About Vermilian: version, channel, commit and build information"
          onClick={() => setShowAbout(true)}
        >
          v{__APP_VERSION__}
        </button>
        {/* Settings must be reachable from the top bar, not only from the left
            rail. The rail renders workspace/project data fetched from YouTrack,
            so when the connection is broken the rail is exactly what fails —
            taking the only Settings button with it and leaving no way to fix
            the credentials. This button depends on nothing. */}
        <Tooltip content="Open Settings">
          <IconButton
            data-testid="topbar-settings-btn"
            icon={Settings}
            size="small"
            kind="tertiary"
            onClick={onOpenSettings}
            aria-label="Open Settings"
          />
        </Tooltip>
        <Tooltip
          content="Exit Vermilian"
        >
          <Button
            size="small"
            kind="tertiary"
            color="negative"
            onClick={() => window.vermilian.quitApp()}
          >
            Exit
          </Button>
        </Tooltip>
        <Tooltip
          content={
            !standup.available
              ? standup.reason
              : hasClaudeKey
                ? 'Daily stand-up report'
                : (aiUnavailableReason ?? 'Checking whether AI is available for this workspace…')
          }
        >
          <Button
            data-testid="standup-btn"
            size="small"
            kind="tertiary"
            leftIcon={Sun}
            onClick={() => setShowStandup(true)}
            disabled={!hasClaudeKey || !standup.available}
          >
            Stand-up
          </Button>
        </Tooltip>
        <Button
          data-testid="daily-review-btn"
          size="small"
          kind="tertiary"
          leftIcon={CheckList}
          onClick={() => setShowDailyReview(true)}
        >
          Daily Review
        </Button>
        <Button
          data-testid="jira-list-btn"
          size="small"
          kind="tertiary"
          onClick={() => setShowJiraList(true)}
        >
          Jira
        </Button>
      </div>

      {/* Connection banner — the projects query is the canary. If it failed,
          every board below is empty for a reason the user cannot otherwise see.
          Says which failure it is (revoked token vs unreachable host) and
          offers the fix directly, rather than leaving a blank screen. */}
      {projectsFailure && (
        // Each failure is named, with its own remedy (VERM-233): a missing or
        // failed reference, a rejected or unpermitted token, no answer, or a
        // server failure — never an empty workspace. Nothing is read with
        // another credential.
        <div className={styles.connectionBanner} data-testid="connection-error-banner" data-cause={projectsFailure.kind}>
          <ProjectsFailureNotice
            failure={projectsFailure}
            workspaceId={legacyStorage ? null : (activeContext.data?.workspaceId ?? null)}
            onRetry={() => void projects.refetch()}
            onOpenSettings={onOpenSettings}
          />
        </div>
      )}

      {/* Break banner — shown when break phase is active */}
      {isBreak && (
        <BreakBanner
          pomodoro={pomodoro}
          osNotifications={osNotifications}
          onStopAndLog={stopAndLog}
          onStopWithoutLogging={() => openStopWithoutLogging()}
        />
      )}

      <div className={styles.body}>
        <WorkspaceNav
          onOpenSettings={onOpenSettings}
          onRequestSwitchWorkspace={requestWorkspaceSwitch}
          onForceSwitchWorkspace={performWorkspaceSwitch}
          onChooseJiraProjects={isJiraWorkspace ? () => setShowJiraProjects(true) : undefined}
        />

        <main className={styles.content}>
          {runwayActive && activeContext.data ? (
            // The Runway view (VERM-85), for either tracker and with or
            // without board projects; it needs no board to be available.
            <RunwayView
              key={activeContext.data.workspaceId}
              workspaceId={activeContext.data.workspaceId}
              workspaceName={activeContext.data.workspaceName}
              tracker={activeContext.data.backend?.kind ?? 'youtrack'}
              searchScope={isJiraWorkspace
                ? { kind: 'jira', workspaceId: activeContext.data.workspaceId }
                : { kind: 'youtrack', projectShortNames: workspaceShortNames }}
              onOpenTicket={(issue) => {
                const ctx = activeContext.data!;
                if (isJiraWorkspace) setSelectedJiraIssue({ workspaceId: ctx.workspaceId, issueKey: issue.idReadable });
                else setSelectedIssue(issue.id);
              }}
              onOpenUnreadable={(ticketId, itemId) => {
                const ctx = activeContext.data!;
                if (isJiraWorkspace) {
                  setSelectedJiraIssue({ workspaceId: ctx.workspaceId, issueKey: ticketId, runwayItemId: itemId });
                } else {
                  setOpenedFromRunway({ issueId: ticketId, itemId });
                  setSelectedIssue(ticketId);
                }
              }}
            />
          ) : activeContext.data?.backend?.kind === 'jira' && activeContext.data.storage !== 'legacy' && priorityDeskActive ? (
            // The Jira Priority Desk (VERM-38): ranks from the local Runway store.
            <JiraPriorityDesk
              workspaceId={activeContext.data.workspaceId}
              workspaceName={activeContext.data.workspaceName}
              projectKeys={activeJiraProjectKeys}
              boards={activeJiraBoards}
              onSelectIssue={(issueKey) => setSelectedJiraIssue({ workspaceId: activeContext.data!.workspaceId, issueKey })}
              onOpenSettings={onOpenSettings}
            />
          ) : activeContext.data?.backend?.kind === 'jira' && activeContext.data.storage !== 'legacy' ? (
            <JiraWorkspaceBoard
              workspaceId={activeContext.data.workspaceId}
              workspaceName={activeContext.data.workspaceName}
              projectKeys={activeJiraProjectKeys}
              boards={activeJiraBoards}
              hiddenStatuses={activeJiraHiddenStatuses}
              defaultAssignee={config.data?.defaultAssignees[activeContext.data.workspaceId] ?? ''}
              onHiddenStatusesSaved={() => void queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY })}
              onChooseProjects={() => setShowJiraProjects(true)}
              selectedIssueKey={openJiraIssueKey}
              onSelectIssue={(issueKey) => setSelectedJiraIssue({ workspaceId: activeContext.data!.workspaceId, issueKey })}
              onOpenSettings={onOpenSettings}
            />
          ) : activeContext.data && !activeContext.data.boardAvailable ? (
            <div className={styles.placeholder} data-testid="workspace-board-unavailable">
              <Text type="text1" style={{ color: 'var(--secondary-text-color, #444444)' }}>
                {activeContext.data.boardUnavailableReason}
              </Text>
            </div>
          ) : priorityDeskActive ? (
            <PriorityDesk
              onSelectIssue={(id) => setSelectedIssue(id)}
              onStartTimer={handleStartTimer}
            />
          ) : activeProject && activeProjectShortName ? (
            <ProjectBoard
              projectId={activeProjectId ?? ''}
              projectName={activeProject.name}
              projectShortName={activeProjectShortName}
              onSelectIssue={(id) => setSelectedIssue(id)}
              onNewTask={() => setShowCreateTask(true)}
              onAiCreate={() => setShowAiCreate(true)}
              onStartTimer={handleStartTimer}
              hasClaudeKey={hasClaudeKey}
              aiUnavailableReason={aiUnavailableReason}
              workspaceId={activeContext.data?.workspaceId ?? ''}
              onCrossBoardDrop={(issue, targetProjectId, targetProjectName) => {
                if (targetProjectId === activeProjectId) return;
                setCrossBoardDrop({ issue, targetProjectId, targetProjectName });
              }}
            />
          ) : workspaceShortNames.length > 0 || (activeRunwayHasTickets && !isJiraWorkspace) ? (
            // All tasks: the workspace's projects plus its Runway tickets
            // (VERM-89). "Select a project" is only for a workspace with
            // neither projects nor Runway tickets.
            <WorkspaceBoard
              workspaceName={workspaceName}
              projectShortNames={workspaceShortNames}
              youtrackLogin={config.data?.youtrackLogin ?? ''}
              workspaceId={activeContext.data?.workspaceId ?? ''}
              defaultAssignee={config.data?.defaultAssignees[activeContext.data?.workspaceId ?? ''] ?? ''}
              onSelectIssue={(id) => setSelectedIssue(id)}
              onNewTask={() => setShowCreateTask(true)}
              onAiCreate={() => setShowAiCreate(true)}
              onStartTimer={handleStartTimer}
              hasClaudeKey={hasClaudeKey}
              aiUnavailableReason={aiUnavailableReason}
            />
          ) : (
            <div className={styles.placeholder}>
              <Text type="text1" style={{ color: 'var(--secondary-text-color, #444444)' }}>
                Select a project from the left rail to get started.
              </Text>
            </div>
          )}

          {openJiraIssueKey && selectedJiraIssue && (
            <JiraIssueDetailPanel
              key={`${selectedJiraIssue.workspaceId}:${openJiraIssueKey}`}
              workspaceId={selectedJiraIssue.workspaceId}
              issueKey={openJiraIssueKey}
              onClose={closeJiraIssue}
              runwayItemId={selectedJiraIssue.issueKey === openJiraIssueKey ? selectedJiraIssue.runwayItemId ?? null : null}
            />
          )}

          {selectedIssueId && (
            <TaskDetailPanel
              issueId={selectedIssueId}
              projectShortName={activeProjectShortName}
              onClose={() => setSelectedIssue(null)}
              onDeleted={() => setSelectedIssue(null)}
              onStartTimer={handleStartTimer}
              onStopAndLog={stopAndLog}
              runwayWorkspaceId={activeContext.data && !isJiraWorkspace ? activeContext.data.workspaceId : null}
              runwayItemId={openedFromRunway?.issueId === selectedIssueId ? openedFromRunway.itemId : null}
            />
          )}
        </main>
      </div>

      {/* Focus overlay — shown during work phase */}
      {timer?.phase === 'work' && (
        <FocusOverlay
          pomodoro={pomodoro}
          soundEnabled={soundEnabled}
          osNotifications={osNotifications}
          onStopAndLog={stopAndLog}
          onStopWithoutLogging={() => openStopWithoutLogging()}
          onCheckpoint={handleCheckpoint}
        />
      )}

      {/* Stop without logging (VERM-290) */}
      {stopNoLog && timer && (
        <StopWithoutLoggingDialog
          issueReadableId={timer.issueReadableId}
          summary={timer.summary}
          elapsedMs={stopNoLog.elapsedMs}
          refusal={stopNoLog.refusal}
          busy={stopNoLogBusy}
          error={stopNoLogError}
          onConfirm={() => void confirmStopWithoutLogging()}
          onKeep={() => setStopNoLog(null)}
        />
      )}

      {/* Modals */}
      {showCreateTask && projects.data && (
        <CreateTaskModal
          projects={projects.data}
          defaultProjectId={activeProjectId}
          onClose={() => setShowCreateTask(false)}
        />
      )}
      {showAiCreate && projects.data && (
        <AiCreateModal
          projects={projects.data}
          defaultProjectId={activeProjectId}
          onClose={() => setShowAiCreate(false)}
        />
      )}
      {showStandup && (
        <StandupModal
          workspaceName={activeContext.data?.workspaceName ?? ''}
          dailyNotesFolder={dailyNotesFolder}
          initialWindow={standupWindow}
          onClose={() => setShowStandup(false)}
          onWindowChange={handleWindowChange}
        />
      )}
      {showAbout && <AboutDialog onClose={() => setShowAbout(false)} />}
      {uncertain.length > 0 && (
        <UncertainWorklogDialog
          entry={uncertain[0]}
          onDone={(id) => setUncertain((u) => u.filter((x) => x.id !== id))}
          onHeld={(id, entry) => {
            setUncertain((u) => u.filter((x) => x.id !== id));
            setHeld((h) => [...h.filter((x) => x.id !== entry.id), entry]);
          }}
        />
      )}
      {uncertain.length === 0 && held.length > 0 && (
        <HeldWorklogDialog
          key={held[0].id}
          entry={held[0]}
          onDone={(id) => setHeld((h) => h.filter((x) => x.id !== id))}
          onHeld={(entry) => setHeld((h) => h.map((x) => (x.id === entry.id ? entry : x)))}
          onUncertain={(id, entry) => {
            setHeld((h) => h.filter((x) => x.id !== id));
            setUncertain((u) => [...u.filter((x) => x.id !== entry.id), entry]);
          }}
        />
      )}
      {showDailyReview && (
        <DailyReviewModal
          onClose={() => setShowDailyReview(false)}
          onSelectIssue={(id) => setSelectedIssue(id)}
        />
      )}

      {showJiraList && (
        <JiraListModal onClose={() => setShowJiraList(false)} onOpenSettings={onOpenSettings} />
      )}

      {showJiraProjects && activeContext.data?.workspaceId && (
        <JiraProjectsModal
          workspaceId={activeContext.data.workspaceId}
          onClose={() => setShowJiraProjects(false)}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
            void queryClient.invalidateQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY });
            void queryClient.invalidateQueries({ queryKey: ['workspace', 'jira-issues'] });
          }}
        />
      )}

      {/* Workspace switch with a running timer (VERM-46) */}
      {pendingSwitch && timer && (
        <WorkspaceSwitchDialog
          timerSummary={timer.summary}
          targetName={pendingSwitch.name}
          stopping={switchStopping}
          onStop={() => void handleSwitchStopTimer()}
          onCancel={() => setPendingSwitch(null)}
        />
      )}

      {/* Timer conflict dialog */}
      {conflict && (
        <TimerConflictDialog
          info={conflict}
          onKeep={() => setConflict(null)}
          onStopAndStart={async () => {
            setConflict(null);
            // A refused worklog keeps the timer; replacing it would lose the unlogged time.
            if (!(await stopAndLogResult())) return;
            startTimerStore(
              conflict.newIssueId,
              conflict.newReadable,
              conflict.newSummary,
              'pomodoro',
              defaultWorklogType,
            );
          }}
        />
      )}

      {/* Quit-protection dialog */}
      {quitDialog && timer && (
        <QuitDialog
          summary={timer.summary}
          elapsedMin={Math.round(getTotalWorkMs(timer) / 60_000)}
          onKeep={() => setQuitDialog(false)}
          onStopAndQuit={handleStopAndQuit}
          logging={quitting}
        />
      )}

      {/* Cross-board move confirmation */}
      {crossBoardDrop && (
        <div className={styles.dialogOverlay}>
          <div data-testid="cross-board-confirm-dialog" className={styles.dialog}>
            <Text type="text1" weight="bold">Move task to another project</Text>
            <Text type="text2">
              Move &apos;{crossBoardDrop.issue.idReadable}: {crossBoardDrop.issue.summary}&apos; to project &apos;{crossBoardDrop.targetProjectName}&apos;?
            </Text>
            <div className={styles.dialogActions}>
              <Button data-testid="cross-board-cancel-btn" kind="secondary" onClick={() => setCrossBoardDrop(null)} disabled={crossBoardMoving}>
                Cancel
              </Button>
              <Button onClick={() => { void handleCrossBoardConfirm(); }} loading={crossBoardMoving}>
                Move
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
