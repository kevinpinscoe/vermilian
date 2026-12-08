// Non-credential application configuration. Persisted to
// `userData/app-config.json`. This object MUST NEVER contain tokens or API keys
// (those live only in safeStorage blobs — see ADR-0004).

import type { OpenBaoScopeConfig } from './openbao';
import type { RunwaySort } from './runwaySort';

export type ThemeSetting = 'light' | 'dark' | 'system';

export interface PomodoroConfig {
  work: number; // minutes
  shortBreak: number;
  longBreak: number;
  longBreakEvery: number; // long break every Nth work block
}

/**
 * One credential reference's local, non-secret sources (ADR-0011 §5,
 * VERM-45). An empty string means unconfigured. These are a command to run and
 * a path to read — never the credential itself.
 */
export interface CredentialSourceConfig {
  command: string;
  file: string;
}

export type StandupWindow = '24h' | '48h' | '7d' | 'custom';

export interface AppConfig {
  youtrackUrl: string;
  youtrackLogin: string; // YouTrack username (login), used to identify the current user

  // Credential sources — tried in priority order for YouTrack token and Claude key.
  // An empty string means "not configured; skip this source."
  //
  // Priority 1 — shell command: stdout (trimmed) is used as the credential.
  //   Examples: op read "op://Personal/YouTrack/token"   (1Password CLI)
  //             bao kv get -field=token secret/youtrack  (OpenBao)
  //             pass show youtrack/token                 (pass)
  //
  // Priority 2 — file path: file content (trimmed) is used as the credential.
  //   Example:  /run/secrets/youtrack-token
  //             ~/.config/youtrack-token
  //
  // Priority 3 — safeStorage encrypted blob (existing fallback; may be unavailable
  //   on Linux without a keyring daemon).
  youtrackTokenCommand: string;
  youtrackTokenFile: string;
  claudeKeyCommand: string;
  claudeKeyFile: string;

  // Jira API token sources — same priority chain as above. Per host: the
  // shared, non-secret Jira profile (site URL, email, cloudId) lives in the
  // _vermilian-jira-overlay YouTrack Article instead (shared/jiraProfile.ts).
  jiraTokenCommand: string;
  jiraTokenFile: string;

  // Per-reference credential sources (ADR-0011 §5, VERM-45), keyed by
  // credential reference. youtrack-1, anthropic-1 and jira-1 never appear
  // here: they resolve through the legacy fields above
  // (shared/credentialRefs.ts). The safeStorage source is the reference's
  // blob, not an entry here.
  credentialSources: Record<string, CredentialSourceConfig>;

  // OpenBao backends (VERM-64), keyed by workspace ID or SETTINGS_SCOPE_ID.
  // Connection details and references only: never a token or a SecretID.
  openbaoScopes: Record<string, OpenBaoScopeConfig>;

  // The Default assignee of each workspace on this computer, by workspace ID
  // (VERM-68): a YouTrack login or a Jira accountId.
  defaultAssignees: Record<string, string>;

  // The All tasks sort each workspace remembers on this computer (VERM-92),
  // by workspace ID: Runway #, tracker priority or ticket ID, and its
  // direction. A local view setting only — never in a Runway snapshot and
  // never written to the tracker. No entry means the usual status sections.
  allTasksSorts: Record<string, RunwaySort>;

  // The Kanban sort each workspace remembers on this computer for its
  // YouTrack project boards (VERM-93), by workspace ID: it orders cards
  // inside each status column, and is kept apart from All tasks' sort.
  // Local only, like allTasksSorts. No entry means today's card order.
  kanbanSorts: Record<string, RunwaySort>;

  // The Runway's Affected host filter each workspace remembers on this
  // computer (VERM-228), by workspace ID. A local view setting only — never in
  // a Runway snapshot, never written to the tracker. No entry means All hosts.
  runwayHostFilters: Record<string, import('./affectedHostFilter').AffectedHostFilter>;

  modelForCreate: string;
  modelForStandup: string;
  // No Settings UI field yet (VERM-8 scope trim, PLAN.md "Trims made under
  // context/time constraints") — exists with a sensible default, matching
  // modelForCreate/modelForStandup's *existence* but not their *editability*.
  modelForRecommendation: string;
  pomodoro: PomodoroConfig;
  soundOnBlockEnd: boolean;
  osNotifications: boolean;
  defaultWorklogType: string;
  dailyNotesFolder: string;
  theme: ThemeSetting;
  // standupScope was withdrawn in VERM-48: stand-ups cover the active
  // workspace only. An older app-config.json may still carry it; it is
  // read with the rest of the file and ignored.
  standupWindow: StandupWindow;
  // Work in ConTower (VERM-126, epic VERM-124): this host's optional ConTower
  // connection. Off by default; an empty socketPath means the platform default
  // (main/services/contowerClient.ts). Never a credential.
  contower: ContowerConfig;
}

export interface ContowerConfig {
  enabled: boolean;
  socketPath: string;
}

export const DEFAULT_CONTOWER_CONFIG: ContowerConfig = { enabled: false, socketPath: '' };

// Keeps only a well-formed ContowerConfig; anything else is the default.
export function sanitiseContowerConfig(value: unknown): ContowerConfig {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_CONTOWER_CONFIG };
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    socketPath: typeof v.socketPath === 'string' ? v.socketPath.trim() : '',
  };
}

// Defaults follow ADR-0006 (Claude model defaults) and task-timer.md / settings.md.
export const DEFAULT_CONFIG: AppConfig = {
  youtrackUrl: '',
  youtrackLogin: '',
  youtrackTokenCommand: '',
  youtrackTokenFile: '',
  claudeKeyCommand: '',
  claudeKeyFile: '',
  jiraTokenCommand: '',
  jiraTokenFile: '',
  credentialSources: {},
  openbaoScopes: {},
  defaultAssignees: {},
  allTasksSorts: {},
  kanbanSorts: {},
  runwayHostFilters: {},
  modelForCreate: 'claude-haiku-4-5-20251001',
  modelForStandup: 'claude-sonnet-4-6',
  modelForRecommendation: 'claude-sonnet-4-6',
  pomodoro: { work: 25, shortBreak: 5, longBreak: 15, longBreakEvery: 4 },
  soundOnBlockEnd: true,
  osNotifications: true,
  defaultWorklogType: 'Development',
  dailyNotesFolder: '',
  theme: 'light',
  standupWindow: '48h',
  contower: { ...DEFAULT_CONTOWER_CONFIG },
};
