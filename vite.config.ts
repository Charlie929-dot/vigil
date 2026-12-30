import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DEV_HOST, DEV_SERVER_FILE, preferredDevPort } from './scripts/dev-port.mjs';

const version = JSON.parse(readFileSync(resolve('extension/manifest.json'), 'utf8')).version;
const firefoxZip = resolve('release', `vigil-firefox-v${version}.zip`);

type PortHttpServer = {
  listening: boolean;
  address(): { port: number } | string | null;
  once(event: string, listener: () => void): void;
};

function devPortFilePlugin() {
  const file = resolve(DEV_SERVER_FILE);
  let ownerPid: number | null = null;
  const write = (http: PortHttpServer) => {
    const addr = http.address();
    if (!addr || typeof addr === 'string') return;
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          port: addr.port,
          host: DEV_HOST,
          url: `http://${DEV_HOST}:${addr.port}`,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    ownerPid = process.pid;
  };
  const remove = () => {
    try {
      const current = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
      if (ownerPid !== null && current.pid === ownerPid) rmSync(file, { force: true });
    } catch {
      // file already removed or replaced
    }
  };
  const bind = (http: PortHttpServer | null | undefined) => {
    if (!http) return;
    if (http.listening) write(http);
    else http.once('listening', () => write(http));
    http.once('close', remove);
  };
  return {
    name: 'vigil-dev-port-file',
    configureServer(server: { httpServer: PortHttpServer | null }) {
      bind(server.httpServer);
    },
    configurePreviewServer(server: { httpServer: PortHttpServer | null }) {
      bind(server.httpServer);
    },
  };
}

export default defineConfig(({ command, mode }) => ({

  base: './',
  // Worktrees may share node_modules through a junction. Keep optimized modules local.
  cacheDir: resolve('.vite'),
  optimizeDeps: { include: ['react', 'react-dom/client', 'lucide-react'] },
  // A temporary smoke server must never replace a running worktree's preview address.
  plugins: [react(), mode !== 'ui-review' && mode !== 'toolbox-test' && devPortFilePlugin()],
  define: {
    'import.meta.env.VIGIL_EXTENSION_DIR': JSON.stringify(command === 'serve' ? resolve('extension') : ''),
    'import.meta.env.VIGIL_EXTENSION_VERSION': JSON.stringify(version),
    'import.meta.env.VIGIL_FIREFOX_ZIP': JSON.stringify(command === 'serve' && existsSync(firefoxZip) ? firefoxZip : ''),
    'import.meta.env.VIGIL_DEV_FOLDER': JSON.stringify(basename(process.cwd())),
  },
  server: {
    host: DEV_HOST,
    port: preferredDevPort(),
    strictPort: false,
  },
  preview: {
    host: DEV_HOST,
    port: preferredDevPort(),
    strictPort: false,
  },
}));
