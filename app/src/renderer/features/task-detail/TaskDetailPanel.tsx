import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useUnsavedDraft } from '../quit/useUnsavedDraft';
import { blurMayCommit } from '../../stores/unsaved';
import { Loader, Text, AttentionBox, Button, IconButton } from '@vibe/core';
import { CloseSmall, Delete, Play, Retry } from '@vibe/icons';
import type { IssueDetail } from '../../../shared/workspace';
import type { BoardIssueFields } from '../../../shared/workspace';
import { FIELD_KEYS, getFieldDef, type FieldKey } from '../../../shared/fields';
import { STATUS_COLORS, PRIORITY_COLORS, CATEGORY_COLORS, getContrastColor } from '../project-board/colors';
import { FocusControl } from '../project-board/FocusControl';
import { OnRunways } from '../runway-locate/OnRunways';
import { RunwayNumberControl } from '../runway/RunwayNumberControl';
import { useWorkInContower, WorkInContowerButton, WorkInContowerChoice, WorkInContowerResult } from '../work-in-contower/WorkInContower';
import { useIssueDetail, usePatchIssue, useDeleteIssue } from './api';
import { selectEditorState, type SelectEditorState } from '../../../shared/projectFieldValues';
import { runwayTicketsKey } from '../runway/api';
import { isSuperseded, useTrackerContext } from '../tracker-context/trackerContext';
import { TicketUnavailable } from '../tracker-context/TicketUnavailable';
import { keepsLastRead, lastReadText, sameRemovalBinding, savedRunwayItemId, type RemovalBinding } from '../tracker-context/unavailable';
import { classifyTicketReadError, trackerFailureOf } from '../../../shared/ticketAvailability';
import { useRunwayEdit, useRunwayItems } from '../runway/api';
import { refreshAll } from '../refresh/manualRefresh';
import { useManualRefresh } from '../refresh/useManualRefresh';
import { RefreshErrors } from '../refresh/RefreshErrors';
import { useProjectFieldValues } from '../project-fields/useProjectFieldValues';
import { useWorkspaceStore } from '../../stores/workspace';
import { useTimerStore, fmtMs, getTotalWorkMs } from '../../stores/timer';
import { useQueryClient } from '@tanstack/react-query';
import { contextUnchanged, currentTrackerContext } from '../tracker-context/trackerCacheIsolation';
import styles from './TaskDetailPanel.module.css';

// Fields with a detailOrder, sorted by it — derived from FIELD_DEFS rather than
// hand-listed. This also fixes dateTimeEntered's previous silent omission
// (it had no fieldName prop and was excluded from Enter-key tab-through).
const DETAIL_FIELD_KEYS: FieldKey[] = FIELD_KEYS
  .filter((k) => getFieldDef(k).detailOrder !== undefined)
  .sort((a, b) => (getFieldDef(a).detailOrder ?? 0) - (getFieldDef(b).detailOrder ?? 0));

// Field advance order for Enter-key navigation
const ADVANCE_ORDER = ['summary', ...DETAIL_FIELD_KEYS];

// Per-field cosmetics that don't belong in the data-only field registry.
const TEXT_PLACEHOLDERS: Partial<Record<FieldKey, string>> = {
  ticket: '—',
  notes: 'Add notes…',
};
const MULTILINE_KEYS = new Set<FieldKey>(['notes']);
const SELECT_COLOR_MAPS: Partial<Record<FieldKey, Record<string, string>>> = {
  status: STATUS_COLORS,
  priority: PRIORITY_COLORS,
  category: CATEGORY_COLORS,
};

// ─── Inline field editors ─────────────────────────────────────────────────────

/**
 * Names an inline editor's unsubmitted change for the quit prompt (VERM-157).
 * The editors save on blur or Enter, and quitting or closing the window blurs
 * nothing, so an edit in progress registers as unsaved until it is committed.
 */
interface UnsavedName {
  id: string;
  label: string;
}

/** Commits an editor's draft for the quit prompt's Save; resolves once the save has started. */
async function saveDraft(commit: () => void | Promise<void>): Promise<boolean> {
  await commit();
  return true;
}

interface TextFieldProps {
  value: string | null;
  placeholder?: string;
  multiline?: boolean;
  readOnly?: boolean;
  onSave: (v: string | null) => void | Promise<void>;
  onEnter?: () => void;
  unsaved?: UnsavedName;
}

function TextField({ value, placeholder, multiline, readOnly, onSave, onEnter, unsaved }: TextFieldProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? '');
  const dirty = !readOnly && editing && (draft.trim() || null) !== (value || null);
  useUnsavedDraft(unsaved?.id ?? '', unsaved?.label ?? '', !!unsaved && dirty, () => saveDraft(commit));

  function commit() {
    setEditing(false);
    return onSave(draft.trim() || null);
  }

  function revert() {
    setEditing(false);
    setDraft(value ?? '');
  }

  if (readOnly) {
    return <span className={styles.fieldValue}>{value ?? '—'}</span>;
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={`${styles.fieldValue} ${styles.fieldValueEditable}`}
        onClick={() => { setDraft(value ?? ''); setEditing(true); }}
      >
        {value || <span className={styles.fieldPlaceholder}>{placeholder ?? 'Click to edit'}</span>}
      </button>
    );
  }

  if (multiline) {
    return (
      <textarea
        className={`${styles.fieldInput} ${styles.fieldInputMultiline}`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => { if (blurMayCommit()) void commit(); }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') revert();
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { commit(); onEnter?.(); }
        }}
        autoFocus
      />
    );
  }

  return (
    <input
      type="text"
      className={styles.fieldInput}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (blurMayCommit()) void commit(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { commit(); onEnter?.(); }
        if (e.key === 'Escape') revert();
      }}
      autoFocus
    />
  );
}

interface SelectFieldProps {
  value: string | null;
  /** How the editor behaves, from the project's values and the latest read (VERM-117). */
  state: SelectEditorState;
  /** The latest read's error, when there is one (shown as Retry's tooltip). */
  readError: string | null;
  onRetry: () => void;
  colorMap?: Record<string, string>;
  onSave: (v: string | null) => void;
  onEnter?: () => void;
}

// A dropdown over the issue's own project's values (VERM-117). Opening an
// issue never changes it: nothing is saved until the user picks a value. A
// saved value that is archived (or no longer in the project) stays shown as
// the current value and is never re-sent; the active values are offered as
// its replacements. Editing is only possible after a successful read: while
// values load or are being re-read (the panel re-reads on every open), or
// after any failed read (even with earlier values cached),
// the current value stays visible and editing is disabled, with Retry. Only a
// field the project allows to be empty can be cleared.
function SelectField({ value, state, readError, onRetry, colorMap, onSave, onEnter }: SelectFieldProps) {
  const [editing, setEditing] = useState(false);

  function handleChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const v = e.target.value || null;
    setEditing(false);
    if (v === value) return;
    if (v === null && !state.clearable) return;
    onSave(v);
    onEnter?.();
  }

  const bg = colorMap && value ? (colorMap[value] ?? '#C4C4C4') : undefined;
  const color = bg ? getContrastColor(bg) : undefined;
  const { mode, options, currentInactive, clearable } = state;

  if (mode !== 'editable') {
    return (
      <span className={styles.selectState}>
        <span className={`${styles.fieldValue} ${bg ? styles.chip : ''}`} style={bg ? { backgroundColor: bg, color } : undefined} data-testid="detail-select-value">
          {value || <span className={styles.fieldPlaceholder}>—</span>}
        </span>
        {mode === 'absent' && <span className={styles.fieldNote} data-testid="detail-select-absent">Not a field in this project</span>}
        {mode === 'loading' && <span className={styles.fieldNote} data-testid="detail-select-loading">Loading values…</span>}
        {mode === 'error' && (
          <button type="button" className={styles.fieldRetry} data-testid="detail-select-retry" title={readError ?? undefined} onClick={onRetry}>
            Couldn't load values — Retry
          </button>
        )}
      </span>
    );
  }

  if (!editing) {
    return (
      <span className={styles.selectState}>
        <button
          type="button"
          data-testid="detail-select-button"
          className={`${styles.fieldValue} ${styles.fieldValueEditable} ${bg ? styles.chip : ''}`}
          style={bg ? { backgroundColor: bg, color } : undefined}
          onClick={() => setEditing(true)}
        >
          {value || <span className={styles.fieldPlaceholder}>—</span>}
        </button>
        {currentInactive && (
          <span className={styles.fieldNote} data-testid="detail-select-inactive">{state.currentArchived ? 'Archived' : 'Not in this project'}</span>
        )}
      </span>
    );
  }

  return (
    <select
      className={styles.fieldSelect}
      data-testid="detail-select"
      value={value ?? ''}
      onChange={handleChange}
      onBlur={() => setEditing(false)}
      autoFocus
    >
      {/* Clearing only where the project allows an empty value; a required
          field with no value shows the blank as a disabled placeholder. */}
      {(clearable || !value) && <option value="" disabled={!clearable}>—</option>}
      {options.map((o) => (
        <option key={o} value={o} disabled={currentInactive && o === value}>
          {currentInactive && o === value ? `${o} (${state.currentArchived ? 'archived' : 'not in this project'})` : o}
        </option>
      ))}
    </select>
  );
}

interface DateFieldProps {
  value: number | null;
  onSave: (v: number | null) => void;
  onEnter?: () => void;
}

function DateField({ value, onSave, onEnter }: DateFieldProps) {
  const [editing, setEditing] = useState(false);

  function toInputValue(epochMs: number | null): string {
    if (!epochMs) return '';
    const d = new Date(epochMs);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function fromInputValue(s: string): number | null {
    if (!s) return null;
    return new Date(s).getTime();
  }

  function formatDisplay(epochMs: number | null): string {
    if (!epochMs) return '—';
    return new Date(epochMs).toLocaleDateString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
    });
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={`${styles.fieldValue} ${styles.fieldValueEditable}`}
        onClick={() => setEditing(true)}
      >
        {value ? formatDisplay(value) : <span className={styles.fieldPlaceholder}>No date</span>}
      </button>
    );
  }

  return (
    <input
      type="date"
      className={styles.fieldInput}
      defaultValue={toInputValue(value)}
      onChange={(e) => {
        onSave(fromInputValue(e.target.value));
        setEditing(false);
        onEnter?.();
      }}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
      autoFocus
    />
  );
}

interface NumberFieldProps {
  value: number | null;
  onSave: (v: number | null) => void | Promise<void>;
  onEnter?: () => void;
  unsaved?: UnsavedName;
}

function clampPercent(raw: string): number | null {
  if (!raw.trim()) return null;
  const n = Number(raw);
  return Number.isNaN(n) ? null : Math.max(0, Math.min(100, Math.round(n)));
}

function NumberField({ value, onSave, onEnter, unsaved }: NumberFieldProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value === null ? '' : String(value));
  const dirty = editing && clampPercent(draft) !== value;
  useUnsavedDraft(unsaved?.id ?? '', unsaved?.label ?? '', !!unsaved && dirty, () => saveDraft(commit));

  function commit() {
    setEditing(false);
    return onSave(clampPercent(draft));
  }

  function revert() {
    setEditing(false);
    setDraft(value === null ? '' : String(value));
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={`${styles.fieldValue} ${styles.fieldValueEditable}`}
        onClick={() => { setDraft(value === null ? '' : String(value)); setEditing(true); }}
      >
        {value === null ? <span className={styles.fieldPlaceholder}>—</span> : `${value}%`}
      </button>
    );
  }

  return (
    <input
      type="number"
      min={0}
      max={100}
      step={1}
      className={styles.fieldInput}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (blurMayCommit()) void commit(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { commit(); onEnter?.(); }
        if (e.key === 'Escape') revert();
      }}
      autoFocus
    />
  );
}

interface LinkFieldProps {
  value: string | null;
  onSave: (v: string | null) => void | Promise<void>;
  onEnter?: () => void;
  unsaved?: UnsavedName;
}

function LinkField({ value, onSave, onEnter, unsaved }: LinkFieldProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? '');
  const dirty = editing && (draft.trim() || null) !== (value || null);
  useUnsavedDraft(unsaved?.id ?? '', unsaved?.label ?? '', !!unsaved && dirty, () => saveDraft(commit));

  function commit() {
    setEditing(false);
    return onSave(draft.trim() || null);
  }

  if (!editing) {
    if (value) {
      return (
        <span className={styles.fieldValue}>
          <button
            type="button"
            className={styles.linkValue}
            onClick={() => void window.vermilian.openExternalUrl(value)}
          >
            {value}
          </button>
          <button
            type="button"
            className={styles.editLinkBtn}
            onClick={() => { setDraft(value); setEditing(true); }}
          >
            Edit
          </button>
        </span>
      );
    }
    return (
      <button
        type="button"
        className={`${styles.fieldValue} ${styles.fieldValueEditable}`}
        onClick={() => { setDraft(''); setEditing(true); }}
      >
        <span className={styles.fieldPlaceholder}>Add link</span>
      </button>
    );
  }

  return (
    <input
      type="url"
      className={styles.fieldInput}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (blurMayCommit()) void commit(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { commit(); onEnter?.(); }
        if (e.key === 'Escape') setEditing(false);
      }}
      placeholder="https://..."
      autoFocus
    />
  );
}

// ─── Field row ────────────────────────────────────────────────────────────────

interface FieldRowProps {
  label: string;
  fieldName?: string;
  children: React.ReactNode;
}

function FieldRow({ label, fieldName, children }: FieldRowProps) {
  return (
    <div className={styles.fieldRow} data-field={fieldName}>
      <Text type="text2" weight="medium" className={styles.fieldLabel}>{label}</Text>
      <div className={styles.fieldValueWrap}>{children}</div>
    </div>
  );
}

// ─── Delete confirmation ──────────────────────────────────────────────────────

function DeleteConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className={styles.deleteConfirm} data-testid="delete-confirm">
      <Text type="text2">Delete this task? This cannot be undone.</Text>
      <div className={styles.deleteActions}>
        <Button size="small" kind="secondary" onClick={onCancel}>Cancel</Button>
        <Button size="small" color="negative" onClick={onConfirm} data-testid="delete-confirm-btn">Delete</Button>
      </div>
    </div>
  );
}

// ─── Main panel ───────────────────────────────────────────────────────────────

interface TaskDetailPanelProps {
  issueId: string;
  projectShortName: string | null;
  onClose: () => void;
  onDeleted: () => void;
  onStartTimer: (issueId: string, idReadable: string, summary: string) => void;
  onStopAndLog: () => Promise<void>;
  /**
   * The active YouTrack workspace, for the Runway # control (VERM-88); null
   * or absent hides the control (no workspace, or a Jira one).
   */
  runwayWorkspaceId?: string | null;
  /** The saved Runway row the panel was opened from, if any (VERM-204). */
  runwayItemId?: string | null;
}

export function TaskDetailPanel({
  issueId,
  projectShortName,
  onClose,
  onDeleted,
  onStartTimer,
  onStopAndLog,
  runwayWorkspaceId = null,
  runwayItemId = null,
}: TaskDetailPanelProps) {
  const { data: lastRead, isError, error, refetch, isFetching, dataUpdatedAt, errorUpdateCount, queryKey: detailKey } = useIssueDetail(issueId);
  // A read discarded because the workspace, connection or credential changed
  // is read again under the new context; it shows as loading (VERM-204).
  const superseded = isError && isSuperseded(error);
  const failure = isError && !superseded ? trackerFailureOf(error) : null;
  // What was read before a failed refresh (VERM-204): kept, marked out of date
  // and read-only, only when the tracker could not be reached; withheld after
  // an authentication, permission or ticket failure, and never shown from a
  // superseded context. Any other error withholds it too.
  // An error with no tracker classification (a local or IPC failure) is
  // classified as such: it says nothing about access, so it is kept too.
  const stale = Boolean(lastRead) && isError && !superseded && keepsLastRead(failure ?? classifyTicketReadError(error));
  const issue = lastRead && (!isError || stale) ? lastRead : undefined;
  const isLoading = !issue && (!isError || superseded);
  // Remove local reference (VERM-204): only for a saved row of this
  // workspace's Runway, which lives in this computer's local SQLite database.
  const runwayItems = useRunwayItems(runwayWorkspaceId);
  const runwayEdit = useRunwayEdit(runwayWorkspaceId ?? '');
  const savedItemId = runwayWorkspaceId
    ? savedRunwayItemId(runwayItems.data?.ok ? runwayItems.data.items : null, 'youtrack', [issueId], runwayItemId)
    : null;
  // Work in ConTower (VERM-127): the active YouTrack workspace and the issue's
  // entity ID (its native ID) and readable key.
  const contower = useWorkInContower(
    runwayWorkspaceId && issue ? { workspaceId: runwayWorkspaceId, issue: { nativeId: issue.id, key: issue.idReadable, summary: issue.summary } } : null,
  );
  // The caller-supplied projectShortName is null from any cross-project view
  // (WorkspaceBoard's "All tasks", and Priority Desk — VERM-5) since neither
  // has one "active project" to hand down. Once the issue itself has loaded,
  // its own project is the authoritative short name and is used instead, so
  // usePatchIssue/useDeleteIssue invalidate the right board cache regardless
  // of which view opened the panel. Falls back to the prop until the issue
  // loads, and stays on the prop for a caller that never had one to begin with.
  const effectiveProjectShortName = issue?.project.shortName ?? projectShortName;
  // The ticket's own project's select-field values (VERM-117), on the active
  // workspace's own connection.
  const activeWorkspaceId = useWorkspaceStore((st) => st.activeWorkspaceId);
  const projectKey = issue?.project.shortName ?? '';
  const fieldValues = useProjectFieldValues(
    activeWorkspaceId,
    useMemo(() => (projectKey ? [projectKey] : []), [projectKey]),
    { revalidateOnMount: true },
  );
  const projectValues = projectKey ? fieldValues.byProject.get(projectKey) : undefined;
  const readError = projectKey ? fieldValues.errors.get(projectKey) ?? null : null;
  // Re-read on every open: until it finishes, the saved values show and editing holds.
  const refreshing = Boolean(projectKey) && fieldValues.refreshing.has(projectKey);
  const patchMutation = usePatchIssue(issueId, effectiveProjectShortName, runwayWorkspaceId);
  const deleteMutation = useDeleteIssue(effectiveProjectShortName);
  const queryClient = useQueryClient();
  const trackerContext = useTrackerContext();
  const removalBinding: RemovalBinding | null = runwayWorkspaceId && savedItemId
    ? { workspaceId: runwayWorkspaceId, tracker: 'youtrack', itemId: savedItemId, context: trackerContext }
    : null;
  // A delete confirmation is for one ticket under one tracker context and one
  // unbroken run of successful reads: the binding carries the count of failed
  // reads, so once a read has failed it can never match again, even after the
  // ticket reads successfully once more. A confirmation that stops matching is
  // cancelled, not hidden, and deletes nothing; deleting needs a new one
  // (VERM-204).
  const deleteBinding = `${issueId}|${trackerContext ?? ''}|${errorUpdateCount}`;
  const [confirmDeleteFor, setConfirmDeleteFor] = useState<string | null>(null);
  const canDelete = Boolean(issue) && !isError && trackerContext !== null;
  const confirmDelete = canDelete && confirmDeleteFor === deleteBinding;
  if (confirmDeleteFor !== null && !confirmDelete) setConfirmDeleteFor(null);
  const [stoppingTimer, setStoppingTimer] = useState(false);
  // Refresh (VERM-163): the issue, then the lists its row or card comes from,
  // so the board behind the panel shows the same state. A list nothing shows is
  // only marked stale. The issue's own failure is the panel's error below.
  const refresh = useManualRefresh(`${activeWorkspaceId ?? ''}|${issueId}`, async () => {
    const projects = new Set([effectiveProjectShortName]);
    await queryClient.refetchQueries({ queryKey: detailKey, exact: true });
    // The issue may have moved to another project.
    projects.add(queryClient.getQueryData<IssueDetail>(detailKey)?.project.shortName ?? null);
    const reads = [...projects].flatMap((sn) => {
      if (!sn) return [];
      const queryKey = ['youtrack', 'issues', sn];
      void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      return queryClient.getQueryCache().findAll({ queryKey, type: 'active' }).map((q) => ({ name: sn, queryKey: q.queryKey }));
    });
    if (runwayWorkspaceId) reads.push({ name: 'Runway tickets', queryKey: [...runwayTicketsKey(runwayWorkspaceId, trackerContext)] });
    return refreshAll(queryClient, reads);
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const timer = useTimerStore((s) => s.timer);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (timer?.issueId !== issueId || timer.phaseStartedAt === null) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [timer?.issueId, timer?.phaseStartedAt, issueId]);

  useEffect(() => {
    function handler(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  // Optimistic update: immediately apply the change to the cache so the field
  // doesn't snap back to the old value while the API call is in flight.
  // On failure, the snapshot is restored and usePatchIssue shows an error toast.
  const patch = useCallback(
    (field: string, value: string | number | null): Promise<void> => {
      // A refresh still reading the issue would answer with the value from before this edit.
      // Resolves once the save has started, so the quit prompt's Save can wait for it.
      if (refresh.busy) return queryClient.cancelQueries({ queryKey: detailKey, exact: true }).then(apply);
      apply();
      return Promise.resolve();
      function apply() {
        const snapshot = queryClient.getQueryData<IssueDetail>(detailKey);
        const context = currentTrackerContext(queryClient);
        if (snapshot) {
          const optimistic: IssueDetail = field === 'summary'
            ? { ...snapshot, summary: (value as string) ?? '' }
            : { ...snapshot, fields: { ...snapshot.fields, [field]: value } };
          queryClient.setQueryData(detailKey, optimistic);
        }
        patchMutation.mutate({ field, value }, {
          onError: () => {
            // Never restored under another tracker context (VERM-248).
            if (snapshot && contextUnchanged(queryClient, context)) queryClient.setQueryData(detailKey, snapshot);
          },
        });
      }
    },
    [patchMutation, queryClient, detailKey, refresh.busy],
  );

  // Advance focus to the next field when Enter is pressed in a single-line editor.
  const advanceField = useCallback((fromField: string) => {
    const idx = ADVANCE_ORDER.indexOf(fromField);
    if (idx < 0 || idx >= ADVANCE_ORDER.length - 1) return;
    const next = ADVANCE_ORDER[idx + 1];
    const el = panelRef.current?.querySelector<HTMLElement>(`[data-field="${next}"] button`);
    el?.click();
  }, []);

  function handleDelete() {
    if (!confirmDelete) return;
    deleteMutation.mutate(issueId, {
      onSuccess: (result) => {
        if (result.ok) onDeleted();
        setConfirmDeleteFor(null);
      },
    });
  }

  function renderFields(f: BoardIssueFields) {
    return (
      <>
        {DETAIL_FIELD_KEYS.map((key) => {
          const def = getFieldDef(key);
          const value = f[key];

          if (def.editor === 'readonly') {
            return (
              <FieldRow key={key} label={def.label} fieldName={key}>
                <TextField
                  value={value ? new Date(value as number).toLocaleString() : null}
                  readOnly
                  onSave={() => { /* read-only */ }}
                />
              </FieldRow>
            );
          }

          const onSave = (v: string | number | null) => patch(key, v);
          const unsaved = issue ? { id: `ticket-${issue.idReadable}-${key}`, label: `${def.label} of ${issue.idReadable}` } : undefined;
          const onEnter = () => advanceField(key);

          switch (def.editor) {
            case 'select':
              return (
                <FieldRow key={key} label={def.label} fieldName={key}>
                  <SelectField
                    value={value as string | null}
                    state={selectEditorState(projectValues, readError, key, value as string | null, refreshing)}
                    readError={readError}
                    onRetry={() => fieldValues.retry(projectKey)}
                    colorMap={SELECT_COLOR_MAPS[key]}
                    onSave={onSave}
                    onEnter={onEnter}
                  />
                </FieldRow>
              );
            case 'date':
              return (
                <FieldRow key={key} label={def.label} fieldName={key}>
                  <DateField value={value as number | null} onSave={onSave} onEnter={onEnter} />
                </FieldRow>
              );
            case 'number':
              return (
                <FieldRow key={key} label={def.label} fieldName={key}>
                  <NumberField value={value as number | null} onSave={onSave} onEnter={onEnter} unsaved={unsaved} />
                </FieldRow>
              );
            case 'link':
              return (
                <FieldRow key={key} label={def.label} fieldName={key}>
                  <LinkField value={value as string | null} onSave={onSave} onEnter={onEnter} unsaved={unsaved} />
                </FieldRow>
              );
            case 'text':
            default:
              return (
                <FieldRow key={key} label={def.label} fieldName={key}>
                  <TextField
                    value={value as string | null}
                    placeholder={TEXT_PLACEHOLDERS[key]}
                    multiline={MULTILINE_KEYS.has(key)}
                    onSave={onSave}
                    onEnter={MULTILINE_KEYS.has(key) ? undefined : onEnter}
                    unsaved={unsaved}
                  />
                </FieldRow>
              );
          }
        })}
      </>
    );
  }

  return (
    <div ref={panelRef} data-testid="task-detail-panel" className={styles.panel}>
      <div className={styles.inner}>
      {/* Header */}
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.headerIdRow}>
            <Text type="text2" weight="medium" className={styles.issueId}>
              <span data-testid="detail-issue-id">{issue?.idReadable ?? issueId}</span>
            </Text>
            {issue && (
              <FocusControl issue={issue} projectShortName={issue.project.shortName} size="medium" />
            )}
            {patchMutation.isPending && (
              <span className={styles.savingBadge}>
                <Loader size={16} />
              </span>
            )}
          </div>
          {issue?.project && (
            <Text type="text2" className={styles.projectName}>
              <span data-testid="detail-project">{issue.project.name}</span>
            </Text>
          )}
        </div>
        <div className={styles.headerActions}>
          <WorkInContowerButton state={contower} />
          {timer?.issueId === issueId ? (
            <Button
              size="small"
              color="negative"
              onClick={async () => { setStoppingTimer(true); await onStopAndLog(); setStoppingTimer(false); }}
              loading={stoppingTimer}
            >
              ⏹ Stop ({fmtMs(getTotalWorkMs(timer))})
            </Button>
          ) : (
            <Button
              data-testid="detail-start-timer"
              size="small"
              kind="secondary"
              leftIcon={Play}
              onClick={() => issue && !stale && onStartTimer(issueId, issue.idReadable, issue.summary)}
              disabled={!issue || stale}
            >
              Start timer
            </Button>
          )}
          <IconButton
            icon={Retry}
            size="small"
            kind="tertiary"
            aria-label={refresh.busy ? 'Refreshing issue' : 'Refresh issue'}
            data-testid="detail-refresh"
            loading={refresh.busy}
            // Held while an edit is being saved, so its value is never read over.
            disabled={refresh.busy || patchMutation.isPending}
            onClick={refresh.run}
          />
          <IconButton
            icon={Delete}
            size="small"
            kind="tertiary"
            aria-label="Delete task"
            // Never offered unless the ticket was just read successfully under
            // the current tracker context (VERM-204).
            disabled={!canDelete}
            data-testid="detail-delete"
            onClick={() => setConfirmDeleteFor(deleteBinding)}
          />
          <IconButton
            icon={CloseSmall}
            size="small"
            kind="tertiary"
            aria-label="Close panel"
            onClick={onClose}
          />
        </div>
      </div>

      <RefreshErrors errors={refresh.errors} testId="detail-refresh-error" />
      <WorkInContowerResult state={contower} className={styles.contowerResult} />
      <WorkInContowerChoice state={contower} />

      {/* Delete confirmation */}
      {confirmDelete && (
        <DeleteConfirm
          onConfirm={handleDelete}
          onCancel={() => setConfirmDeleteFor(null)}
        />
      )}

      {/* Loading */}
      {isLoading && (
        <div className={styles.loaderWrap}>
          <Loader size={32} />
        </div>
      )}

      {/* Unavailable (VERM-204): the classified reason and its actions */}
      {failure && (
        <TicketUnavailable
          failure={failure}
          ticketKey={issueId}
          trackerName="YouTrack"
          retrying={isFetching}
          onRetry={() => void refetch()}
          onOpenInTracker={() => void window.vermilian.openTrackerIssue({ tracker: 'youtrack', key: issueId })}
          onKeep={onClose}
          removal={removalBinding ? {
            binding: removalBinding,
            remove: async (confirmed) => {
              // Only the reference the confirmation was opened for, and only
              // while it is still this panel's (VERM-204).
              if (!sameRemovalBinding(confirmed, removalBinding)) return false;
              const ok = await runwayEdit.run({ op: 'remove', itemId: confirmed.itemId });
              if (ok) onClose();
              return ok;
            },
          } : null}
        />
      )}

      {stale && (
        <div className={styles.errorWrap} data-testid="ticket-stale">
          <AttentionBox type="warning" title="Out of date" text={lastReadText(dataUpdatedAt)} />
        </div>
      )}

      {/* Error that is not a tracker read failure */}
      {isError && !superseded && !failure && (
        <div className={styles.errorWrap}>
          <AttentionBox
            type="negative"
            title="Failed to load issue"
            text={(error as Error)?.message ?? 'An error occurred.'}
            onClose={() => refetch()}
          />
        </div>
      )}

      {/* Content */}
      {issue && !isLoading && (
        // Kept after a failed refresh: read-only until it is read again.
        <div className={styles.body} data-testid="detail-body" data-stale={stale ? 'true' : 'false'} inert={stale}>
          {/* Summary */}
          <div className={styles.summaryWrap} data-field="summary">
            <TextField
              value={issue.summary}
              placeholder="Summary"
              onSave={(v) => patch('summary', v ?? '')}
              onEnter={() => advanceField('summary')}
              unsaved={{ id: `ticket-${issue.idReadable}-summary`, label: `Summary of ${issue.idReadable}` }}
            />
          </div>

          {runwayWorkspaceId && (
            <RunwayNumberControl
              key={runwayWorkspaceId}
              workspaceId={runwayWorkspaceId}
              ticket={{ tracker: 'youtrack', keys: [issue.idReadable], entityId: issue.id }}
              displayKey={issue.idReadable}
            />
          )}

          {/* Every Runway on this computer holding this ticket (VERM-281). */}
          <OnRunways key={issue.id} ticket={{ tracker: 'youtrack', keys: [issue.idReadable], entityId: issue.id }} />

          <div className={styles.fields}>
            {renderFields(issue.fields)}
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
