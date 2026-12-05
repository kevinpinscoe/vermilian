import { test, expect, type ElectronApplication } from '@playwright/test';
import { launchApp, launchAppUnconfigured } from './helpers/launch';

// VERM-197: About shows the build stamped in at build time and the running
// platform, and "Copy build information" puts exactly the same text on the
// clipboard. The e2e package is built by package-e2e-build.sh without
// VERMILIAN_BUILD_* stamping, so it must say development / unknown: an
// unstamped build never claims to be stable or preview.

const ROWS = [
  ['Version', 'about-version'],
  ['Channel', 'about-channel'],
  ['Commit', 'about-commit'],
  ['Build date', 'about-build-date'],
  ['Platform', 'about-platform'],
] as const;

const OS_NAMES: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

async function checkAbout(app: ElectronApplication, opener: string) {
  const window = await app.firstWindow();
  await window.getByTestId(opener).click();
  const modal = window.getByTestId('about-modal');
  await expect(modal).toBeVisible();

  const { version, platform, arch } = await app.evaluate(({ app: a }) => ({
    version: a.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));
  await expect(modal.getByTestId('about-version')).toHaveText(version);
  await expect(modal.getByTestId('about-channel')).toHaveText('development');
  await expect(modal.getByTestId('about-commit')).toHaveText('unknown');
  await expect(modal.getByTestId('about-build-date')).toHaveText(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  await expect(modal.getByTestId('about-platform')).toHaveText(`${OS_NAMES[platform] ?? 'unknown'} ${arch}`);

  const shown: string[] = [];
  for (const [label, id] of ROWS) shown.push(`${label}: ${(await modal.getByTestId(id).textContent()) ?? ''}`);

  // The test's own private display owns this clipboard (VERM-154), never the desktop's.
  await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
  await modal.getByTestId('about-copy').click();
  await expect(modal.getByTestId('about-copy')).toHaveText('Copied ✓');
  const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(copied).toBe(['Vermilian build information', ...shown].join('\n'));

  await modal.getByTestId('about-close').click();
  await expect(modal).toBeHidden();
}

test.describe('About dialog (VERM-197)', () => {
  test('top-bar version opens About; Copy puts the shown values on the clipboard', async () => {
    const app = await launchApp();
    try {
      await checkAbout(app, 'topbar-about-btn');
    } finally {
      await app.close();
    }
  });

  test('About is reachable from first-run Settings too', async () => {
    const app = await launchAppUnconfigured();
    try {
      await checkAbout(app, 'settings-about-btn');
    } finally {
      await app.close();
    }
  });
});
