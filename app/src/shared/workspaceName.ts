// Renaming a workspace (VERM-283): what a new display name must satisfy.
// Only the display name changes; the workspace ID and everything keyed by it
// stay as they are. Pure TypeScript: no Electron, no React.

import type { VermilianConfig } from './workspace';

/** Two names that differ only in case or surrounding spaces are the same name. */
export function workspaceNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/**
 * Why `name` cannot be a workspace's name, or null when it can. `others` are
 * the names of every other workspace.
 */
export function workspaceNameRefusal(name: string, others: Iterable<string>): string | null {
  if (name.trim() === '') return 'A workspace name cannot be empty. Nothing was saved.';
  const key = workspaceNameKey(name);
  for (const other of others) {
    if (workspaceNameKey(other) === key) {
      return `Another workspace is already named "${other.trim()}". Choose a different name. Nothing was saved.`;
    }
  }
  return null;
}

/**
 * The first refusal among the workspaces a layout edit renames, or null. A
 * workspace is renamed when its name differs from the one in `base`, the
 * layout the edit was made from; only renamed workspaces are checked, so names
 * that already clash elsewhere never block an unrelated change. `stored` adds
 * the names storage holds now (workspace ID → name), so a name taken on
 * another computer since the layout was read is refused too.
 */
export function layoutRenameRefusal(
  config: VermilianConfig,
  base: VermilianConfig | null,
  stored: ReadonlyMap<string, string> = new Map(),
): string | null {
  if (!base) return null;
  const was = new Map(base.workspaces.map((w) => [w.id, w.name]));
  for (const ws of config.workspaces) {
    const before = was.get(ws.id);
    if (before === undefined || before === ws.name) continue;
    if (ws.name !== ws.name.trim()) return 'A workspace name cannot start or end with spaces. Nothing was saved.';
    const others = [
      ...config.workspaces.filter((w) => w.id !== ws.id).map((w) => w.name),
      ...[...stored].filter(([id]) => id !== ws.id).map(([, name]) => name),
    ];
    const refused = workspaceNameRefusal(ws.name, others);
    if (refused) return refused;
  }
  return null;
}
