import React from 'react';
import { AttentionBox } from '@vibe/core';
import { projectsUnavailable, useActiveWorkspace, useProjects } from '../workspace-nav/api';
import { TrackerCredentialFix } from './TrackerCredentialFix';

/**
 * In Settings (VERM-233): when the active workspace's YouTrack credential does
 * not resolve here, say so and offer the same fix as the board's banner. Shows
 * nothing while the connection works, and nothing for other failures (the
 * fields below are what fixes those).
 */
export function WorkspaceYouTrackStatus() {
  const projects = useProjects();
  const active = useActiveWorkspace();
  const failure = projects.isError ? projectsUnavailable(projects.error) : null;
  if (!failure?.credential) return null;
  const backend = active.data?.backend;
  const credentialRef = backend?.kind === 'youtrack' ? backend.credentialRef : null;
  return (
    <div data-testid="settings-workspace-youtrack-unavailable" role="alert">
      <AttentionBox
        type="negative"
        title={`YouTrack is not available for “${active.data?.workspaceName || 'this workspace'}”`}
        text="Its credential reference did not resolve on this computer, so its projects cannot be listed."
      />
      <TrackerCredentialFix tracker="YouTrack" credentialRef={credentialRef} message={failure.message} onRetry={() => void projects.refetch()} />
    </div>
  );
}
