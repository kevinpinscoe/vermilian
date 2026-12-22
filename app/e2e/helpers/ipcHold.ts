import type { ElectronApplication } from '@playwright/test';

// Holding IPC calls, so a test decides the order things happen in instead of
// hoping a slow machine produces it (VERM-268). The handler is wrapped in the
// main process of the app under test; nothing in the app itself changes.

const KEY = '__verm268holds';

interface Hold {
  opened: Promise<void>;
  open: () => void;
}

/** From now on each call to `channel` waits for releaseIpc before its handler runs. */
export async function holdIpc(app: ElectronApplication, channel: string): Promise<void> {
  await app.evaluate(({ ipcMain }, { key, name }) => {
    type Handler = (...a: unknown[]) => Promise<unknown>;
    const handlers = (ipcMain as never as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
    const next = handlers.get(name);
    if (!next) throw new Error(`no IPC handler for ${name}`);
    let open!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    const hold: Hold = { opened, open };
    const holds = ((globalThis as never as Record<string, Record<string, Hold>>)[key] ??= {});
    holds[name] = hold;
    handlers.set(name, async (...a: unknown[]) => {
      await hold.opened;
      return next(...a);
    });
  }, { key: KEY, name: channel });
}

/** Lets every held call to `channel` through, and every later one. */
export const releaseIpc = (app: ElectronApplication, channel: string): Promise<void> =>
  app.evaluate((_e, { key, name }) => (globalThis as never as Record<string, Record<string, Hold>>)[key][name].open(), { key: KEY, name: channel });
