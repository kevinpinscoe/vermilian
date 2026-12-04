// Local cache of the workspace configuration in userData/workspace-config.json.
// This is the offline-safe fallback; the source of truth that syncs across
// machines is the _vermilian-config YouTrack Article (see services/articleConfig.ts).
// On startup the article is loaded and mirrored back into this file.

import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { VermilianConfig } from '../../shared/workspace';
import { keepCopy, readFailureReason, writeFileAtomic } from './atomicFile';

function filePath(): string {
  return path.join(app.getPath('userData'), 'workspace-config.json');
}

type LayoutRead =
  | { kind: 'ok'; config: VermilianConfig }
  | { kind: 'missing' }
  | { kind: 'damaged'; reason: string };

function isLayout(value: unknown): value is VermilianConfig {
  const v = value as VermilianConfig | null;
  return typeof v === 'object' && v !== null && Array.isArray(v.workspaces) && v.workspaces.every((w) =>
    typeof w === 'object' && w !== null && typeof w.id === 'string' && Array.isArray(w.folders)
    && w.folders.every((f) => typeof f === 'object' && f !== null && Array.isArray(f.projectIds)));
}

async function readLayoutFile(): Promise<LayoutRead> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath(), 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'damaged', reason: readFailureReason(e) };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isLayout(parsed)) return { kind: 'ok', config: parsed };
    return { kind: 'damaged', reason: 'it does not contain a layout' };
  } catch {
    return { kind: 'damaged', reason: raw.trim() === '' ? 'it is empty' : 'it is not complete, valid JSON' };
  }
}

/** The cached layout is there but unusable, and nothing else has one (VERM-166). */
export class LayoutUnreadableError extends Error {}

/**
 * The cached layout, or null when there is none. A damaged cache throws: null
 * means a first launch, which creates a default layout and shares it.
 */
export async function readWorkspaceConfig(): Promise<VermilianConfig | null> {
  const result = await readLayoutFile();
  if (result.kind === 'damaged') {
    throw new LayoutUnreadableError(
      `The saved workspace layout cannot be read (${result.reason}), and no shared layout is available. ` +
        `Nothing has been changed. File: ${filePath()}`,
    );
  }
  return result.kind === 'ok' ? result.config : null;
}

/** Whether the cache is there but unusable. */
export async function layoutCacheDamaged(): Promise<boolean> {
  return (await readLayoutFile()).kind === 'damaged';
}

let writeChain: Promise<unknown> = Promise.resolve();

export function writeWorkspaceConfig(config: VermilianConfig): Promise<void> {
  const text = JSON.stringify(config, null, 2);
  const next = writeChain.then(async () => {
    // A damaged cache is kept before the valid layout replaces it.
    if ((await readLayoutFile()).kind === 'damaged') await keepCopy(filePath(), 'damaged');
    await writeFileAtomic(filePath(), text);
  });
  writeChain = next.catch(() => undefined);
  return next;
}
