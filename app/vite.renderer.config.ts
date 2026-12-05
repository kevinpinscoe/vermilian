import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { version } from './package.json';
import { buildStampFromEnv } from './src/shared/buildInfo';

// https://vitejs.dev/config
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
    // VERM-197: build identification for the About dialog, stamped at build time
    // from VERMILIAN_BUILD_CHANNEL / _COMMIT / _DATE (see src/shared/buildInfo.ts).
    __BUILD_STAMP__: JSON.stringify(buildStampFromEnv(process.env, version, new Date())),
  },
});
