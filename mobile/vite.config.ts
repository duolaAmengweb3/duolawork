import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, searchForWorkspaceRoot } from 'vite';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'));
const gradle = fs.readFileSync(
  fileURLToPath(new URL('./android/app/build.gradle', import.meta.url)),
  'utf8'
);
const versionCodeMatch = gradle.match(/^\s*versionCode\s+(\d+)/m);
const versionCode = versionCodeMatch ? Number(versionCodeMatch[1]) : 15;
const versionName = String(pkg.version || '3.2.1');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __DW_NATIVE_SHELL__: 'true',
    __DW_MOBILE_VERSION_NAME__: JSON.stringify(versionName),
    __DW_MOBILE_VERSION_CODE__: versionCode
  },
  publicDir: fileURLToPath(new URL('../src/web/public/', import.meta.url)),
  build:{rollupOptions:{output:{manualChunks(id){if(id.includes('/node_modules/@xterm/'))return 'xterm';}}}},
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: [searchForWorkspaceRoot(workspace)] } }
});
