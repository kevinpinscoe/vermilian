// The application menu (VERM-271): Electron's default Edit, View and Window
// menus (and the macOS app menu), with a File menu that carries Backup… and Restore… (VERM-272).
// No Electron import, so the template is unit-tested; window.ts installs it.

import type { MenuItemConstructorOptions } from 'electron';

export interface ApplicationMenuActions {
  backup: () => void;
  restore: () => void;
}

export function applicationMenuTemplate(platform: NodeJS.Platform, actions: ApplicationMenuActions): MenuItemConstructorOptions[] {
  const isMac = platform === 'darwin';
  return [
    ...(isMac ? [{ role: 'appMenu' } as const] : []),
    {
      id: 'file',
      label: 'File',
      submenu: [
        { id: 'file-backup', label: 'Backup…', click: () => actions.backup() },
        { id: 'file-restore', label: 'Restore…', click: () => actions.restore() },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
}
