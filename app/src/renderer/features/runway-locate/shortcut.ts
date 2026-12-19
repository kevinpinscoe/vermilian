// Find on Runways' keyboard shortcut (VERM-281): Ctrl+Shift+F (Cmd+Shift+F on
// macOS). It works while typing, since it needs the modifiers; "/" stays the
// board search's. Pure: unit-tested without a DOM.

export interface LocateShortcutEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export const FIND_ON_RUNWAYS_SHORTCUT = (mac: boolean) => (mac ? '⌘⇧F' : 'Ctrl+Shift+F');

export function isFindOnRunwaysShortcut(e: LocateShortcutEvent, mac: boolean): boolean {
  if (e.key.toLowerCase() !== 'f' || !e.shiftKey || e.altKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
