import React from 'react';
import { projectsUnavailable, useActiveWorkspace, useProjects } from '../workspace-nav/api';
import { ProjectsFailureNotice } from './ProjectsFailureNotice';

/**
 * In Settings (VERM-233): when the active workspace's project list cannot be
 * read, say why for that workspace and its own credential reference — a
 * missing reference, a failed source, a rejected or unpermitted token, no
 * answer or a server failure — with the same remedy as the board's banner.
 * Per-workspace storage only: the fix is the workspace's reference, never
 * the Settings YouTrack token, which legacy storage fixes in the fields below.
 * Shows nothing while the connection works.
 */
export function WorkspaceYouTrackStatus() {
  const projects = useProjects();
  const active = useActiveWorkspace();
  const ctx = active.data;
  if (!ctx || ctx.storage === 'legacy' || ctx.backend?.kind !== 'youtrack') return null;
  const failure = projects.isError ? projectsUnavailable(projects.error, { credentialRef: ctx.backend.credentialRef }) : null;
  if (!failure) return null;
  return (
    <div data-testid="settings-workspace-youtrack-unavailable" data-cause={failure.kind} role="alert">
      <ProjectsFailureNotice
        failure={failure}
        workspaceName={ctx.workspaceName || ctx.workspaceId}
        workspaceId={ctx.workspaceId}
        onRetry={() => void projects.refetch()}
      />
    </div>
  );
}
