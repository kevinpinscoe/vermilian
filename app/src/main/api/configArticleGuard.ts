// Preventing accidental cross-machine synchronization (VERM-254, ADR-0015 D12).
//
// Once a computer keeps its own workspaces, no configuration article is read
// or written on it. Every reader already asks the storage mode first
// (VERM-246, VERM-247); this is the one place no caller can get past. Each
// YouTrack call that touches a configuration article — `_vermilian-config`,
// the workspace articles, the storage marker, the Jira overlay — is refused
// before anything is sent, in machine-local mode.
//
// The one exception is the explicit *Import from old shared configuration…*:
// inside `readingForLegacyImport`, and only there, the three listings it needs
// may be read. Writes stay refused there too. Master-plan text is tracker
// data, not configuration, and is not guarded.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkspaceStorageMode } from '../../shared/storageActivation';

/** The listings the legacy import reads; nothing else is allowed even there. */
const IMPORT_READS = ['listWorkspaceArticles', 'listMigrationSourceArticles', 'listStorageMarkerArticles'] as const;

const OTHER_CALLS = [
  'getVermilianArticle', 'lookupVermilianArticle', 'findJiraArticle',
  'createVermilianArticle', 'updateVermilianArticle', 'deleteVermilianArticle',
  'createWorkspaceArticle', 'createStorageMarkerArticle', 'createJiraArticle',
] as const;

/** Every YouTrack client call that reads or writes a configuration article. */
export const CONFIG_ARTICLE_CALLS = [...IMPORT_READS, ...OTHER_CALLS] as const;
type ConfigArticleCall = (typeof CONFIG_ARTICLE_CALLS)[number];

export class ConfigArticleRefusedError extends Error {
  constructor(readonly call: string) {
    super('Workspaces are stored on this computer, so the old shared configuration in YouTrack is not read or written.');
    this.name = 'ConfigArticleRefusedError';
  }
}

let storageMode: () => WorkspaceStorageMode = () => 'legacy';

/** Tells the guard which storage this computer uses (main/ipc.ts). */
export function setConfigArticleStorageMode(mode: () => WorkspaceStorageMode): void {
  storageMode = mode;
}

interface Allowance {
  active: boolean;
}
const importing = new AsyncLocalStorage<Allowance>();

/** Runs the legacy import's reads. The allowance ends when `read` settles, for any callback it left behind too. */
export async function readingForLegacyImport<T>(read: () => Promise<T>): Promise<T> {
  const allowance: Allowance = { active: true };
  try {
    return await importing.run(allowance, read);
  } finally {
    allowance.active = false;
  }
}

function assertAllowed(call: ConfigArticleCall): void {
  if (storageMode() !== 'machine-local') return;
  if (importing.getStore()?.active && (IMPORT_READS as readonly string[]).includes(call)) return;
  console.error(`Refused a configuration-article call on a machine-local computer: ${call}`);
  throw new ConfigArticleRefusedError(call);
}

/** The client with every configuration-article call guarded; every other call is the client's own. */
export function guardConfigArticles<T extends object>(client: T): T {
  const guarded = { ...client } as Record<string, unknown>;
  for (const call of CONFIG_ARTICLE_CALLS) {
    guarded[call] = async (...args: unknown[]) => {
      assertAllowed(call);
      return (client as Record<string, (...a: unknown[]) => unknown>)[call](...args);
    };
  }
  return guarded as T;
}
