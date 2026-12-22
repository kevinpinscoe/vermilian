// The application menu template (VERM-271).

import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { applicationMenuTemplate } from './applicationMenu';

function fileMenu(t: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  const file = t.find((m) => m.id === 'file');
  return (file?.submenu ?? []) as MenuItemConstructorOptions[];
}

describe('applicationMenuTemplate', () => {
  it('has a File menu with Backup… and keeps the default Edit, View and Window menus', () => {
    const t = applicationMenuTemplate('linux', { backup: () => {}, restore: () => {} });
    expect(t.map((m) => m.role ?? m.id)).toEqual(['file', 'editMenu', 'viewMenu', 'windowMenu']);
    expect(fileMenu(t).map((i) => i.id ?? i.role ?? i.type)).toEqual(['file-backup', 'file-restore', 'separator', 'quit']);
    expect(fileMenu(t)[0].label).toBe('Backup…');
  });

  it('keeps the macOS app menu first, and File closes the window there', () => {
    const t = applicationMenuTemplate('darwin', { backup: () => {}, restore: () => {} });
    expect(t.map((m) => m.role ?? m.id)).toEqual(['appMenu', 'file', 'editMenu', 'viewMenu', 'windowMenu']);
    expect(fileMenu(t)[3].role).toBe('close');
  });

  it('runs the backup action when Backup… is chosen', () => {
    const backup = vi.fn();
    const item = fileMenu(applicationMenuTemplate('linux', { backup, restore: () => {} }))[0];
    (item.click as () => void)();
    expect(backup).toHaveBeenCalledTimes(1);
  });

  it('runs the restore action when Restore… is chosen', () => {
    const restore = vi.fn();
    const item = fileMenu(applicationMenuTemplate('linux', { backup: () => {}, restore }))[1];
    expect(item.label).toBe('Restore…');
    (item.click as () => void)();
    expect(restore).toHaveBeenCalledTimes(1);
  });
});
