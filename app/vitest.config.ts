import { defineConfig } from 'vitest/config';
import { keepTestTmpOutOfHome } from './e2e/helpers/testTmp';

// Before any worker starts (FLDW-47).
keepTestTmpOutOfHome();

// Unit tests cover pure logic (board grouping/filtering/sorting, API transforms).
// They run in a plain Node environment — no Electron, no DOM. E2E (Playwright)
// lives separately under e2e/ and is excluded here.
export default defineConfig({
  // Unit tests exercise the e2e-build code paths too (VERM-106); the runtime flag still gates them.
  define: { __VERMILIAN_E2E_BUILD__: 'true' },
  test: {
    environment: 'node',
    // harness-tests/ checks the e2e harness's own rules; it is outside e2e/ so Playwright never collects it.
    include: ['src/**/*.test.ts', 'harness-tests/**/*.test.ts', 'scripts/**/*.test.ts'],
    exclude: ['node_modules/**', 'out/**', 'e2e/**'],
    // On macOS every commit to the state and Runway databases is flushed with
    // F_FULLFSYNC (VERM-265), so commit-heavy tests take several seconds on a
    // real disk. The default 5 s stays everywhere else.
    ...(process.platform === 'darwin' ? { testTimeout: 30_000 } : {}),
  },
});
