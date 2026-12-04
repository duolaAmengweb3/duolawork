import { defineConfig, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: fileURLToPath(new URL('../src/web/public/', import.meta.url)),
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: [searchForWorkspaceRoot(workspace)] } }
});
