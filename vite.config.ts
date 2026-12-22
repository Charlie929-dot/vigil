import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const version = JSON.parse(readFileSync(resolve('extension/manifest.json'), 'utf8')).version;
const firefoxXpi = resolve('build', 'vigil-firefox-v2.6.0.xpi');
const firefoxZip = resolve('release', `vigil-firefox-v${version}.zip`);

export default defineConfig(({ command }) => ({

  base: './',
  plugins: [react()],
  define: {
    'import.meta.env.VIGIL_EXTENSION_DIR': JSON.stringify(command === 'serve' ? resolve('extension') : ''),
    'import.meta.env.VIGIL_FIREFOX_XPI': JSON.stringify(command === 'serve' && existsSync(firefoxXpi) ? firefoxXpi : ''),
    'import.meta.env.VIGIL_FIREFOX_ZIP': JSON.stringify(command === 'serve' && existsSync(firefoxZip) ? firefoxZip : ''),
    'import.meta.env.VIGIL_DEV_FOLDER': JSON.stringify(basename(process.cwd())),
  },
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
}));
