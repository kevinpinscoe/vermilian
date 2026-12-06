// What the new-workspace form fills in when Jira is chosen (VERM-215).
//
// Vermilian does not record when a workspace was last used, so "the Jira
// workspace you are using" is the active one when it is Jira, and otherwise
// the first Jira workspace in rail order. With no Jira workspace the shared
// Jira profile (Settings → Jira) gives the site URL and email; it holds no
// credential reference, so that stays at the form's own default.
//
// Only non-secret values move: a credential *reference* is a name, never a
// token. Pure TypeScript: no Electron, no React.

import type { JiraProfile } from './jiraProfile';
import type { Workspace } from './workspace';

export interface JiraFormDefaults {
  siteUrl: string;
  email: string;
  credentialRef: string | null;
  source: 'workspace' | 'profile' | 'none';
}

const usable = (c: Workspace['jiraConnection']): c is NonNullable<Workspace['jiraConnection']> =>
  !!c && !!c.siteUrl.trim() && !!c.email.trim();

export function jiraFormDefaults(
  workspaces: readonly Workspace[],
  activeId: string,
  profile: Pick<JiraProfile, 'siteUrl' | 'email'> | null | undefined,
): JiraFormDefaults {
  const active = workspaces.find((w) => w.id === activeId)?.jiraConnection;
  const first = [...workspaces].sort((a, b) => a.order - b.order).map((w) => w.jiraConnection).find(usable);
  const from = usable(active) ? active : first;
  if (from) return { siteUrl: from.siteUrl, email: from.email, credentialRef: from.credentialRef, source: 'workspace' };
  if (profile?.siteUrl && profile.email) {
    return { siteUrl: profile.siteUrl, email: profile.email, credentialRef: null, source: 'profile' };
  }
  return { siteUrl: '', email: '', credentialRef: null, source: 'none' };
}

/**
 * The credential reference after choosing `kind`. A value the form filled in
 * itself (empty, a backend's `-1` default, or the carried-forward Jira
 * reference) follows the backend; a value the user typed is kept.
 */
export function credentialRefForBackend(
  current: string,
  kind: 'youtrack' | 'jira',
  jiraDefault: string | null,
): string {
  const filled = ['', 'youtrack-1', 'jira-1', ...(jiraDefault ? [jiraDefault] : [])];
  if (!filled.includes(current)) return current;
  return kind === 'jira' ? (jiraDefault ?? 'jira-1') : 'youtrack-1';
}

export interface NewWorkspaceConnectionFields {
  siteUrl: string;
  email: string;
  credentialRef: string;
}

/**
 * The form's connection fields after choosing `kind`. Jira's site URL and
 * email are filled only where empty, so typed values stay; they are never
 * submitted for a YouTrack workspace. The credential reference follows
 * credentialRefForBackend. Only names are returned: no credential value.
 */
export function formForBackend(
  current: NewWorkspaceConnectionFields,
  kind: 'youtrack' | 'jira',
  jira: JiraFormDefaults,
): NewWorkspaceConnectionFields {
  return {
    siteUrl: kind === 'jira' ? current.siteUrl || jira.siteUrl : current.siteUrl,
    email: kind === 'jira' ? current.email || jira.email : current.email,
    credentialRef: credentialRefForBackend(current.credentialRef, kind, jira.credentialRef),
  };
}
