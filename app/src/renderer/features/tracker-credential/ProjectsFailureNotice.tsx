import React from 'react';
import { AttentionBox, Button } from '@vibe/core';
import type { ProjectsFailure } from '../workspace-nav/api';
import { TrackerCredentialFix } from './TrackerCredentialFix';
import styles from './TrackerCredentialFix.module.css';

interface ProjectsFailureNoticeProps {
  failure: ProjectsFailure;
  /** The active workspace's name, when it has one (per-workspace storage). */
  workspaceName?: string | null;
  /** The active workspace's id under per-workspace storage; null under legacy storage. */
  workspaceId: string | null;
  onRetry: () => void;
  onOpenSettings?: () => void;
}

/**
 * Why the project list could not be read, and what fixes it (VERM-233): the
 * same text and remedy in the connection banner and in Settings. A failure of
 * the workspace's own credential — missing, a failed source, rejected or not
 * permitted — names the workspace and its reference and offers the reference's
 * fix (TrackerCredentialFix), never another credential. No answer or a server
 * failure is not a credential problem and offers Try again only.
 */
export function ProjectsFailureNotice({ failure, workspaceName = null, workspaceId, onRetry, onOpenSettings }: ProjectsFailureNoticeProps) {
  const title = workspaceName && failure.kind.startsWith('credential')
    ? `YouTrack is not available for “${workspaceName}”`
    : workspaceName ? `${failure.title} — “${workspaceName}”` : failure.title;
  return (
    <div className={styles.fix} data-testid="projects-failure" data-cause={failure.kind}>
      <AttentionBox type="negative" title={title} text={`${failure.message} ${failure.guidance}`} />
      {failure.credential && workspaceId ? (
        <TrackerCredentialFix
          tracker="YouTrack"
          credentialRef={failure.credentialRef}
          message={failure.message}
          onRetry={onRetry}
          onOpenSettings={onOpenSettings}
          bindWorkspaceId={failure.kind === 'credential-missing' || failure.kind === 'credential-binding' ? workspaceId : null}
          bindingRefused={failure.kind === 'credential-binding'}
        />
      ) : (
        <div className={styles.form}>
          {failure.credentialRef && (
            <span className={styles.detail}>Credential reference: <code data-testid="projects-failure-ref">{failure.credentialRef}</code></span>
          )}
          {onOpenSettings && (failure.kind !== 'unreachable' && failure.kind !== 'server' || !workspaceId) && (
            <Button size="small" kind="primary" onClick={onOpenSettings}>Open Settings</Button>
          )}
          <Button size="small" kind="tertiary" onClick={onRetry} data-testid="projects-failure-retry">Retry</Button>
        </div>
      )}
    </div>
  );
}
