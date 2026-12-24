import React, { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AttentionBox, IconButton, Loader, Text } from '@vibe/core';
import { CloseSmall, Retry } from '@vibe/icons';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { commentTimeLabel, jiraDetailRows } from './jiraDetail';
import { needsJiraReconnect } from '../../../shared/jiraConnection';
import { applyJiraDirectRead, boardIssueOf } from './jiraBoardSync';
import { runwayTicketsKey } from '../runway/api';
import { readTracker, trackerFailureOf } from '../../../shared/ticketAvailability';
import { isSuperseded, retryTrackerRead, useTrackerContext } from '../tracker-context/trackerContext';
import { TicketUnavailable } from '../tracker-context/TicketUnavailable';
import { sameRemovalBinding, savedRunwayItemId, type RemovalBinding } from '../tracker-context/unavailable';
import { contextUnchanged } from '../tracker-context/trackerCacheIsolation';
import { useRunwayEdit, useRunwayItems } from '../runway/api';
import { refreshAll } from '../refresh/manualRefresh';
import { useManualRefresh } from '../refresh/useManualRefresh';
import { RefreshErrors } from '../refresh/RefreshErrors';
import { JiraRunwaySection } from './JiraRunwaySection';
import { RunwayNumberControl } from '../runway/RunwayNumberControl';
import { OnRunways } from '../runway-locate/OnRunways';
import { useWorkInContower, WorkInContowerButton, WorkInContowerChoice, WorkInContowerResult } from '../work-in-contower/WorkInContower';
import styles from './JiraIssueDetailPanel.module.css';

interface JiraIssueDetailPanelProps {
  workspaceId: string;
  issueKey: string;
  onClose: () => void;
  /** The saved Runway row the panel was opened from, if any (VERM-204). */
  runwayItemId?: string | null;
}

// Under the tracker context it was read in (VERM-204); last, so the
// ['workspace', 'jira-issue-detail', workspaceId] prefix still reaches it.
export const workspaceJiraIssueDetailQueryKey = (workspaceId: string, issueKey: string, context: string | null) =>
  ['workspace', 'jira-issue-detail', workspaceId, issueKey, context] as const;

// The Markdown is remote content (shared/adf.ts escapes it, but it is still
// untrusted): raw HTML is skipped, images are never loaded, and a link opens
// in the system browser (http(s) only, enforced in main) rather than
// navigating the app window.
const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (href) void window.vermilian.openExternalUrl(href);
      }}
      rel="noreferrer"
    >
      {children}
    </a>
  ),
  img: ({ alt }) => <span>{alt ? `[${alt}]` : '[image]'}</span>,
};

function JiraMarkdown({ text, testId }: { text: string; testId: string }) {
  return (
    <div className={styles.markdown} data-testid={testId}>
      <Markdown remarkPlugins={[remarkGfm]} skipHtml components={MARKDOWN_COMPONENTS}>
        {text}
      </Markdown>
    </div>
  );
}

/**
 * A Jira issue's detail, read-only (VERM-35): its Jira fields, description and
 * comments. YouTrack-only fields (Category, Notes, …) are not shown, and
 * there is no edit, delete or timer control, because nothing in Phase 1
 * writes to Jira. The one editable part is the Priority Desk section
 * (VERM-38): Focus, rank and Why now, kept in Vermilian's local store.
 */
export function JiraIssueDetailPanel({ workspaceId, issueKey, onClose, runwayItemId = null }: JiraIssueDetailPanelProps) {
  const queryClient = useQueryClient();
  const context = useTrackerContext();
  const detailKey = workspaceJiraIssueDetailQueryKey(workspaceId, issueKey, context);
  const ticketsKey = runwayTicketsKey(workspaceId, context);
  const query = useQuery({
    queryKey: detailKey,
    enabled: context !== null,
    retry: retryTrackerRead,
    queryFn: async ({ signal }) => {
      const res = await readTracker(window.vermilian.getWorkspaceJiraIssueDetail({ workspaceId, issueKey, context: context as string }));
      // A direct read is the issue itself, not the search index, so it also
      // freshens the board's card; an older poll result cannot undo it, nor
      // a full read whose index lags it, for a bounded grace period
      // (VERM-39, shared/jiraPoll.ts). Never applied once abandoned.
      // Only under the context it was asked under (VERM-248).
      if (res.ok && !signal.aborted && contextUnchanged(queryClient, context)) applyJiraDirectRead(queryClient, workspaceId, boardIssueOf(res.issue));
      return res;
    },
    staleTime: 60 * 1000,
  });

  // Refresh (VERM-163): the panel's own direct read, which also freshens the
  // board's card, and the Runway tickets, where a card from outside the
  // board's projects comes from.
  const refresh = useManualRefresh(`${workspaceId}|${issueKey}`, () =>
    refreshAll(queryClient, [
      // A failure with nothing loaded is already the panel's own error.
      { name: issueKey, queryKey: detailKey, onlyIfRestored: true },
      { name: 'Runway tickets', queryKey: ticketsKey },
    ]));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const result = query.data;
  // Shown only from a read that succeeded and has not failed since (VERM-204).
  // A Jira failure replaces what was read; a thrown one (a superseded context)
  // withholds it, so nothing read under another context or credential stays.
  const loaded = result?.ok && !query.isError ? result : null;
  // A read discarded because the context changed is read again: loading (VERM-204).
  const superseded = query.isError && isSuperseded(query.error);
  const failure = result && !result.ok ? result.message : query.error && !superseded ? (query.error as Error).message : null;
  // The classified failure, when the tracker was asked (VERM-203/204).
  const classified = result && !result.ok ? result.failure ?? null : query.error && !superseded ? trackerFailureOf(query.error) : null;
  const runwayItems = useRunwayItems(workspaceId);
  const runwayEdit = useRunwayEdit(workspaceId);
  const savedItemId = savedRunwayItemId(runwayItems.data?.ok ? runwayItems.data.items : null, 'jira', [issueKey], runwayItemId);
  const removalBinding: RemovalBinding | null = savedItemId ? { workspaceId, tracker: 'jira', itemId: savedItemId, context } : null;
  // Work in ConTower (VERM-127): the Jira issue's numeric ID (its native ID)
  // and key; the workspace's cloudId is resolved in the main process.
  const contower = useWorkInContower(
    loaded
      ? { workspaceId, issue: { nativeId: loaded.issue.id, key: loaded.issue.idReadable, summary: loaded.issue.summary, url: loaded.issueUrl } }
      : null,
  );

  return (
    <aside className={styles.panel} data-testid="jira-issue-detail-panel" aria-label={`Jira issue ${issueKey}, read-only`}>
      <div className={styles.inner}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.idRow}>
            {loaded ? (
              // Opens in the system browser rather than navigating the app window (VERM-66).
              <a
                className={`${styles.issueKey} ${styles.issueKeyLink}`}
                href={loaded.issueUrl}
                onClick={(e) => {
                  e.preventDefault();
                  void window.vermilian.openExternalUrl(loaded.issueUrl);
                }}
                onAuxClick={(e) => {
                  if (e.button !== 1) return;
                  e.preventDefault();
                  void window.vermilian.openExternalUrl(loaded.issueUrl);
                }}
                rel="noreferrer"
                title="Open in Jira"
                aria-label={`Open ${loaded.issue.idReadable} in Jira`}
                data-testid="jira-detail-issue-key"
              >
                {loaded.issue.idReadable}
              </a>
            ) : (
              <span className={styles.issueKey} data-testid="jira-detail-issue-key">{issueKey}</span>
            )}
            <span className={styles.readOnly} title="Nothing in this version changes Jira issues.">Jira · read-only</span>
          </div>
          {loaded && <span className={styles.projectName} data-testid="jira-detail-project">{loaded.issue.project.name}</span>}
        </div>
        <div className={styles.headerActions}>
          <WorkInContowerButton state={contower} />
          <IconButton
            icon={Retry}
            size="small"
            kind="tertiary"
            aria-label={refresh.busy ? 'Refreshing issue' : 'Refresh issue'}
            data-testid="jira-detail-refresh"
            loading={refresh.busy}
            disabled={refresh.busy}
            onClick={refresh.run}
          />
          <IconButton icon={CloseSmall} size="small" kind="tertiary" aria-label="Close panel" data-testid="jira-detail-close" onClick={onClose} />
        </div>
      </div>

      <RefreshErrors errors={refresh.errors} testId="jira-detail-refresh-error" />
      <WorkInContowerResult state={contower} className={styles.contowerResult} />
      <WorkInContowerChoice state={contower} />

      {(query.isLoading || superseded || (context === null && !result)) && (
        <div className={styles.loaderWrap}><Loader size={32} /></div>
      )}

      {classified && (
        <TicketUnavailable
          failure={classified}
          ticketKey={issueKey}
          trackerName="Jira"
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
          onOpenInTracker={() => void window.vermilian.openTrackerIssue({ tracker: 'jira', key: issueKey, workspaceId })}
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

      {failure && !classified && (
        <div className={styles.errorWrap}>
          <AttentionBox
            data-testid="jira-detail-error"
            type="negative"
            title={needsJiraReconnect(result) ? 'Reconnect Jira to see this issue' : "Couldn't load this Jira issue"}
            text={failure}
          />
        </div>
      )}

      {loaded && (
        <div className={styles.body}>
          <Text type="text1" weight="bold" className={styles.summary}>
            <span data-testid="jira-detail-summary">{loaded.issue.summary}</span>
          </Text>

          <dl className={styles.fields}>
            {jiraDetailRows(loaded.issue).map((row) => (
              <div key={row.key} className={styles.fieldRow} data-testid="jira-detail-field" data-field={row.key}>
                <dt className={styles.fieldLabel}>{row.label}</dt>
                <dd className={styles.fieldValue}>{row.value}</dd>
              </div>
            ))}
          </dl>

          {/* The Runway # (VERM-88): independent of the Priority Desk below — a
              ticket can be on the Runway with no Desk slot. Matched by the key
              it was opened with as well as the key Jira answered with. */}
          <RunwayNumberControl
            key={workspaceId}
            workspaceId={workspaceId}
            ticket={{ tracker: 'jira', keys: [loaded.issue.idReadable, issueKey], entityId: null }}
            displayKey={loaded.issue.idReadable}
          />
          {/* Every Runway on this computer holding this ticket (VERM-281). */}
          <OnRunways key={loaded.issue.idReadable} ticket={{ tracker: 'jira', keys: [...new Set([loaded.issue.idReadable, issueKey])], entityId: null }} />

          <JiraRunwaySection workspaceId={workspaceId} issueKey={loaded.issue.idReadable} />

          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>Description</h4>
            {loaded.content.description ? (
              <JiraMarkdown text={loaded.content.description} testId="jira-detail-description" />
            ) : (
              <p className={styles.empty} data-testid="jira-detail-description-empty">No description.</p>
            )}
          </section>

          <section className={styles.section}>
            <h4 className={styles.sectionTitle}>
              Comments <span className={styles.count} data-testid="jira-detail-comment-count">{loaded.content.comments.length}</span>
            </h4>
            {loaded.content.comments.length === 0 && <p className={styles.empty}>No comments.</p>}
            {loaded.content.comments.map((c) => (
              <article key={c.id} className={styles.comment} data-testid="jira-detail-comment" data-comment-id={c.id}>
                <div className={styles.commentMeta}>
                  <span className={styles.commentAuthor}>{c.author || 'Unknown'}</span>
                  <span className={styles.commentTime}>{commentTimeLabel(c.created, c.updated)}</span>
                </div>
                <JiraMarkdown text={c.markdown} testId="jira-detail-comment-body" />
              </article>
            ))}
          </section>
        </div>
      )}
      </div>
    </aside>
  );
}
