import { test, expect, type ElectronApplication } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { freshUserDataDir, launchAppWithUserDataDir, launchSecondInstance } from './helpers/launch';

// VERM-174 (ADR-0014 §10): one Vermilian process per application data
// directory. A second launch on the same directory, however the directory is
// spelled, exits by itself and the first instance shows and focuses its window;
// separate directories run side by side; a killed instance never blocks the
// next launch. Every launch is isolated (VERM-154): private display, fresh
// profile directories, fake tracker.

const apps: ElectronApplication[] = [];

async function open(userDataDir: string): Promise<ElectronApplication> {
  const app = await launchAppWithUserDataDir(userDataDir);
  apps.push(app);
  await app.firstWindow();
  return app;
}

async function secondInstanceCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as { __vermilianSecondInstances?: number }).__vermilianSecondInstances ?? 0);
}

async function windowState(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows();
    const w = all[0];
    return { count: all.length, visible: w.isVisible(), minimized: w.isMinimized() };
  });
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
});

test('a second launch on the same data directory exits and the first is shown and focused', async () => {
  const dir = freshUserDataDir();
  const first = await open(dir);
  await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());

  const second = await launchSecondInstance(dir);

  expect(second.code, second.output).toBe(0);
  expect(second.signal).toBeNull();
  await expect.poll(() => secondInstanceCount(first)).toBe(1);
  // Restored (where the display has a window manager to minimize it at all) and shown.
  await expect.poll(() => windowState(first)).toEqual({ count: 1, visible: true, minimized: false });
  // The first instance is still the working one.
  await expect((await first.firstWindow()).locator('body')).toBeVisible();
});

test('a symbolic link, a trailing slash or a ".." path to the same directory cannot start a second instance', async () => {
  const dir = freshUserDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const link = `${dir}-link`;
  fs.symlinkSync(dir, link, 'dir');
  try {
    const first = await open(link);
    const spellings = [dir, `${dir}/`, path.join(dir, '..', path.basename(dir)), link];
    for (const [i, spelling] of spellings.entries()) {
      const second = await launchSecondInstance(spelling);
      expect(second.code, `${spelling}\n${second.output}`).toBe(0);
      await expect.poll(() => secondInstanceCount(first)).toBe(i + 1);
    }
    // The first instance was pointed at the real directory, not the link.
    const userData = await first.evaluate(({ app }) => app.getPath('userData'));
    expect(userData).toBe(fs.realpathSync.native(dir));
  } finally {
    fs.rmSync(link, { force: true });
  }
});

test('separate data directories run side by side', async () => {
  const a = await open(freshUserDataDir());
  const b = await open(freshUserDataDir());
  const [pathA, pathB] = await Promise.all([
    a.evaluate(({ app }) => app.getPath('userData')),
    b.evaluate(({ app }) => app.getPath('userData')),
  ]);
  expect(pathA).not.toBe(pathB);
  expect((await windowState(a)).count).toBe(1);
  expect((await windowState(b)).count).toBe(1);
  expect(await secondInstanceCount(a)).toBe(0);
  expect(await secondInstanceCount(b)).toBe(0);
});

test('an instance that was killed does not block the next launch on its directory', async () => {
  const dir = freshUserDataDir();
  const killed = await launchAppWithUserDataDir(dir);
  await killed.firstWindow();
  const exited = killed.waitForEvent('close');
  killed.process().kill('SIGKILL');
  await exited;

  const next = await open(dir);
  expect((await windowState(next)).count).toBe(1);
  // And the new one holds the directory in its turn.
  const second = await launchSecondInstance(dir);
  expect(second.code, second.output).toBe(0);
  await expect.poll(() => secondInstanceCount(next)).toBe(1);
});
