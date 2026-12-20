import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { basename } from 'node:path';

export default defineConfig({
  base: './',
  plugins: [react()],
  define: { 'import.meta.env.VIGIL_DEV_FOLDER': JSON.stringify(basename(process.cwd())) },
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
});
