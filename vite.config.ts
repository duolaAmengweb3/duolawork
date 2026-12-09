import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(rootDir, 'src/web'),
  publicDir: path.join(rootDir, 'src/web/public'),
  plugins: [react(), tailwindcss()],
  define: { __DW_NATIVE_SHELL__: 'false' },
  build: {
    outDir: path.join(rootDir, 'dist/web'),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rollupOptions:{output:{experimentalMinChunkSize:12000,manualChunks(id){if(id.includes('/node_modules/@xterm/'))return 'xterm';if(/\/src\/web\/(?:SettingsPage|SettingsNotifications|ConnectorsPage|VaultPage|SchedulesPage|MembersUsagePage)\.tsx$/.test(id))return 'admin-pages';}}}
  },
  server: {
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:8780'
    }
  }
});
