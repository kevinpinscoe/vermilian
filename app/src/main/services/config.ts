// Non-credential settings persisted to `userData/app-config.json`.
// Tokens/keys are never written here (they live in safeStorage — see credentials.ts).

import { app } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppConfig, DEFAULT_CONFIG, sanitiseContowerConfig } from '../../shared/config';
import { sanitiseCredentialSources } from '../../shared/credentialRefs';
import { SETTINGS_SCOPE_ID, sanitiseOpenBaoScopes } from '../../shared/openbao';
import { applicationWriteGate } from './applicationWriteGate';
import { sanitiseRunwaySorts } from '../../shared/runwaySort';
import { sanitiseHostFilters } from '../../shared/affectedHostFilter';
import type { SettingsBackup, SettingsDamage, SettingsRecoveryAction, SettingsRecoveryResult } from '../../shared/settingsRecovery';
import { IS_E2E } from '../e2e';
import { keepCopy, readFailureReason, writeFileAtomic } from './atomicFile';

function configPath(): string {
  return path.join(app.getPath('userData'), 'app-config.json');
}

// The last settings that were saved or first read whole, for recovery only.
function backupPath(): string {
  return `${configPath()}.last-good`;
}

function stringEntries(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function merge(partial: Partial<AppConfig>): AppConfig {
  return {
    ...DEFAULT_CONFIG,
    ...partial,
    pomodoro: { ...DEFAULT_CONFIG.pomodoro, ...(partial.pomodoro ?? {}) },
    credentialSources: sanitiseCredentialSources(partial.credentialSources),
    openbaoScopes: sanitiseOpenBaoScopes(partial.openbaoScopes),
    defaultAssignees: stringEntries(partial.defaultAssignees),
    allTasksSorts: sanitiseRunwaySorts(partial.allTasksSorts),
    kanbanSorts: sanitiseRunwaySorts(partial.kanbanSorts),
    runwayHostFilters: sanitiseHostFilters(partial.runwayHostFilters),
    contower: sanitiseContowerConfig(partial.contower),
  };
}

// ─── Reading (VERM-166) ──────────────────────────────────────────────────────
// A missing file is a first launch. A file that is there but cannot be read, or
// does not hold settings, is damaged: it is never treated as empty.

type ReadResult =
  | { kind: 'ok'; config: AppConfig }
  | { kind: 'missing' }
  | { kind: 'damaged'; reason: string };

/** Why `value` is not a settings object, or null. Names a field, never a value. */
function settingsProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it does not contain settings';
  const v = value as Record<string, unknown>;
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG)) {
    if (!(key in v)) continue;
    // Maps are cleaned entry by entry in merge(); a wrong scalar cannot be.
    const wrong = typeof fallback === 'object'
      ? key === 'pomodoro' && (typeof v[key] !== 'object' || v[key] === null || Array.isArray(v[key]))
      : typeof v[key] !== typeof fallback;
    if (wrong) return `"${key}" has the wrong type`;
  }
  return null;
}

async function readSettingsFile(file: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'damaged', reason: readFailureReason(e) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not the parser's message: it can quote the file.
    return { kind: 'damaged', reason: raw.trim() === '' ? 'it is empty' : 'it is not complete, valid JSON' };
  }
  const problem = settingsProblem(parsed);
  return problem ? { kind: 'damaged', reason: problem } : { kind: 'ok', config: merge(parsed as Partial<AppConfig>) };
}

// Once damaged, always damaged until the user acts. Otherwise a file repaired
// outside the app would be overwritten by a form still showing the defaults.
let damage: { file: string; reason: string } | null = null;
let loaded: { file: string; config: AppConfig } | null = null;
// A read that began before a recovery must not bring the damage back after it.
let epoch = 0;
let onDamage: () => void = () => undefined;

export function setSettingsDamageNotifier(fn: () => void): void {
  onDamage = fn;
}

function currentDamage(): { file: string; reason: string } | null {
  return damage?.file === configPath() ? damage : null;
}

async function readSettings(): Promise<ReadResult> {
  const known = currentDamage();
  if (known) return { kind: 'damaged', reason: known.reason };
  const file = configPath();
  const began = epoch;
  const result = await readSettingsFile(file);
  if (result.kind === 'ok') loaded = { file, config: result.config };
  if (result.kind === 'damaged' && began === epoch && !currentDamage()) {
    damage = { file, reason: result.reason };
    console.warn(`[vermilian] settings file cannot be read (${result.reason}); saves are refused until it is recovered`);
    onDamage();
  }
  return result;
}

export async function readConfig(): Promise<AppConfig> {
  const result = await readSettings();
  if (result.kind === 'ok') return seedE2e(result.config);
  if (result.kind === 'damaged') {
    // Never the e2e seed: an unreadable file is not a connected app.
    return loaded?.file === configPath() ? seedE2e({ ...loaded.config }) : { ...DEFAULT_CONFIG };
  }
  return seedE2e({ ...DEFAULT_CONFIG });
}

// Under e2e, present as "connected" so AppShell renders without a real backend.
// Set VERMILIAN_E2E_UNCONFIGURED=1 to skip this seed and test the first-run flow.
function seedE2e(cfg: AppConfig): AppConfig {
  if (IS_E2E && !cfg.youtrackUrl && !process.env.VERMILIAN_E2E_UNCONFIGURED) {
    return { ...cfg, youtrackUrl: 'http://e2e.local' };
  }
  return cfg;
}

export const SETTINGS_UNREADABLE_MESSAGE =
  'The settings file cannot be read, so nothing was saved. Choose an action in the message at the top of the window.';

type ConfigChange = (current: AppConfig) => Partial<AppConfig> | null;

// Saves run one after another, each from the file as the previous one left it
// (VERM-162): two at once lost one's change, or failed on the shared .tmp file.
// Since VERM-247 they take their turn in the application write gate, which
// serializes them with every other local write.

/** The settings kept per workspace, by workspace ID (ADR-0015 D13 preferences). */
export const WORKSPACE_KEYED = ['defaultAssignees', 'allTasksSorts', 'kanbanSorts', 'runwayHostFilters', 'openbaoScopes'] as const;

/**
 * The workspaces whose own settings entries differ between `before` and
 * `after` (added, removed or changed). The Settings-wide OpenBao scope is not
 * a workspace.
 */
export function workspacePreferenceChanges(before: AppConfig, after: AppConfig): string[] {
  const changed = new Set<string>();
  for (const key of WORKSPACE_KEYED) {
    const a = (before[key] ?? {}) as Record<string, unknown>;
    const b = (after[key] ?? {}) as Record<string, unknown>;
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (key === 'openbaoScopes' && id === SETTINGS_SCOPE_ID) continue;
      if (JSON.stringify(a[id]) !== JSON.stringify(b[id])) changed.add(id);
    }
  }
  return [...changed].sort();
}

/**
 * Saves a change to the settings. A change that depends on the current settings
 * (one entry of a map) is given as a function, which runs when its turn comes;
 * returning null saves nothing and resolves to null.
 */
export function writeConfig(patch: Partial<AppConfig>): Promise<AppConfig>;
export function writeConfig(change: ConfigChange): Promise<AppConfig | null>;
export function writeConfig(change: Partial<AppConfig> | ConfigChange): Promise<AppConfig | null> {
  // A failed save reaches its own caller and does not block the next one.
  return applicationWriteGate.run(() => applyChange(change), 'none');
}

async function applyChange(change: Partial<AppConfig> | ConfigChange): Promise<AppConfig | null> {
  const before = await readSettings();
  if (before.kind === 'damaged') throw new Error(SETTINGS_UNREADABLE_MESSAGE);
  const current = seedE2e(before.kind === 'ok' ? before.config : { ...DEFAULT_CONFIG });
  const patch = typeof change === 'function' ? change(current) : change;
  if (patch === null) return null;
  const next = merge({ ...current, ...patch });
  // A change to a workspace's own settings is refused while that workspace
  // is locked, or while its lock cannot be established (VERM-247).
  applicationWriteGate.assertWritable({ workspaces: workspacePreferenceChanges(current, next) });
  const text = serialise(next);
  // Never write what the next read would refuse.
  const problem = settingsProblem(JSON.parse(text));
  if (problem) throw new Error(`The settings were not saved: ${problem}.`);
  await writeFileAtomic(configPath(), text);
  loaded = { file: configPath(), config: next };
  await updateBackup(text, before.kind === 'missing');
  return next;
}

// Defensive: strip any token-like keys that should never be persisted here.
// Every write goes through this, backups and recoveries included.
function serialise(config: AppConfig): string {
  const sanitized = config as unknown as Record<string, unknown>;
  delete sanitized.youtrackToken;
  delete sanitized.claudeKey;
  delete sanitized.jiraToken;
  delete sanitized.apiKey;
  return JSON.stringify(config, null, 2);
}

// ─── Last good copy and recovery (VERM-166) ──────────────────────────────────

// The settings were saved, so a backup that cannot follow is not the save's
// failure. `keepOld`: the settings were missing, so the backup there may be the
// only copy of what the user had; it is kept under another name first.
async function updateBackup(text: string, keepOld: boolean): Promise<void> {
  try {
    if (keepOld) await keepBackup();
    await writeFileAtomic(backupPath(), text);
  } catch (e) {
    console.warn(`[vermilian] the last good settings copy was not updated (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

async function keepBackup(): Promise<void> {
  if ((await readSettingsFile(backupPath())).kind === 'ok') await keepCopy(backupPath(), 'kept');
}

/** At start-up: makes the first last-good copy of settings that predate it. */
export function ensureSettingsBackup(): Promise<void> {
  // Copies the settings as they are; changes no setting, so no lock check.
  const next = applicationWriteGate.exclusive(async () => {
    const now = await readSettings();
    if (now.kind !== 'ok' || (await readSettingsFile(backupPath())).kind === 'ok') return;
    await updateBackup(serialise({ ...now.config }), false);
  });
  return next.catch(() => undefined);
}

async function backupState(): Promise<SettingsBackup> {
  const result = await readSettingsFile(backupPath());
  if (result.kind === 'missing') return { available: false, reason: 'no copy has been made yet' };
  if (result.kind === 'damaged') return { available: false, reason: result.reason };
  try {
    return { available: true, savedAt: (await fs.stat(backupPath())).mtimeMs };
  } catch (e) {
    return { available: false, reason: readFailureReason(e) };
  }
}

/** The damage to show the user, or null when the settings are readable. */
export async function settingsDamage(): Promise<SettingsDamage | null> {
  await readSettings();
  const known = currentDamage();
  if (!known) return null;
  return { ...known, usingLoaded: loaded?.file === known.file, backup: await backupState() };
}

/**
 * One recovery action, in turn with the saves. The damaged file is kept under
 * its own name before anything replaces it, and it is replaced in one step, so
 * a failure or a crash at any point leaves the damaged file where it was or the
 * new one complete, never a missing file that would look like a first launch.
 */
export function recoverSettings(action: SettingsRecoveryAction, confirmed: boolean): Promise<SettingsRecoveryResult> {
  // Recovery of a damaged settings file is never gated on workspace locks
  // (like journal recovery): it must stay possible whatever else is damaged.
  return applicationWriteGate.exclusive(() => recover(action, confirmed));
}

async function recover(action: SettingsRecoveryAction, confirmed: boolean): Promise<SettingsRecoveryResult> {
  const known = currentDamage();
  if (!known) return { ok: true, kept: null };
  if (action === 'retry') {
    const result = await readSettingsFile(known.file);
    if (result.kind === 'damaged') {
      damage = { file: known.file, reason: result.reason };
      return { ok: false, message: `The settings file still cannot be read: ${result.reason}.` };
    }
    if (result.kind === 'missing') {
      return { ok: false, message: 'The settings file is no longer there. Put it back, or choose another action.' };
    }
    recovered(result.config);
    return { ok: true, kept: null };
  }
  if (action !== 'restore' && action !== 'defaults') return { ok: false, message: 'Unknown action.' };
  if (action === 'defaults' && confirmed !== true) return { ok: false, message: 'Starting with defaults was not confirmed.' };

  let config: AppConfig;
  if (action === 'restore') {
    // Checked again now, not when the button was drawn.
    const backup = await readSettingsFile(backupPath());
    if (backup.kind !== 'ok') return { ok: false, message: 'The last good copy can no longer be read. Nothing was changed.' };
    config = backup.config;
  } else {
    config = merge({});
  }
  try {
    const exists = await fs.lstat(known.file).then(() => true, (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    const kept = exists ? await keepCopy(known.file, 'damaged') : null;
    // The next save replaces the backup, so the copy from before the reset is kept.
    if (action === 'defaults') await keepBackup();
    await writeFileAtomic(known.file, serialise(config));
    recovered(config);
    return { ok: true, kept };
  } catch (e) {
    return { ok: false, message: `The settings could not be recovered (${readFailureReason(e)}). The damaged file is unchanged.` };
  }
}

function recovered(config: AppConfig): void {
  epoch += 1;
  damage = null;
  loaded = { file: configPath(), config };
}
