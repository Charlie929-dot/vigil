import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEV_HOST,
  cleanupDevPort,
  findFreePort,
  killProcessTree,
  preferredDevPort,
} from './dev-port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

async function waitForUrl(url, timeoutMs = 15000, childExit = () => null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exitCode = childExit();
    if (exitCode !== null) {
      throw new Error(`Vite exited before becoming ready (exit code ${exitCode}); Electron was not started.`);
    }
    try {
      const res = await fetch(url, { redirect: 'error' });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function runSync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: false, ...opts });
    p.on('error', reject);
    p.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

async function main() {
  if (!isWin) {
    console.error(
      '[VIGIL] Desktop app development requires Windows 10/11.\n' +
        'On macOS/Linux you can develop the web renderer (`npm run dev`) or run the server (`npm run server`).',
    );
    process.exit(1);
  }

  console.log('[VIGIL] Ensuring native Windows watcher is built...');
  await runSync(process.execPath, [path.join(ROOT, 'scripts', 'build-watcher.mjs'), '--if-needed']);

  console.log('[VIGIL] Compiling Electron main & preload...');
  await runSync(npmCmd, ['run', 'build:electron'], { shell: isWin });

  const preferredPort = preferredDevPort();
  const { skipped } = await cleanupDevPort({ port: preferredPort });
  for (const { pid, command } of skipped) {
    console.warn(
      `[VIGIL] 端口 ${preferredPort} 被非 Vite 进程占用 (PID ${pid}${command ? `: ${command}` : ''})，` +
        '将自动探测下一个空闲端口。',
    );
  }
  const port = await findFreePort(DEV_HOST, preferredPort);
  const devUrl = `http://${DEV_HOST}:${port}`;

  console.log(`[VIGIL] Starting Vite dev server on ${devUrl}...`);
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const portArgs = ['--port', String(port), '--strictPort'];
  const vite = fs.existsSync(viteBin)
    ? spawn(process.execPath, [viteBin, ...portArgs], { cwd: ROOT, stdio: 'inherit', shell: false })
    : spawn(npmCmd, ['run', 'dev', '--', ...portArgs], { cwd: ROOT, stdio: 'inherit', shell: isWin });

  let viteExitCode = null;
  vite.once('exit', (code) => {
    viteExitCode = code ?? -1;
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (vite.exitCode === null && vite.pid) killProcessTree(vite.pid);
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });

  try {
    await waitForUrl(devUrl, 15000, () => viteExitCode);
  } catch (err) {
    cleanup();
    throw err;
  }

  console.log('[VIGIL] Launching Electron desktop app...');
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', isWin ? 'electron.exe' : 'electron');
  const electronCmd = fs.existsSync(electronExe)
    ? electronExe
    : path.join(ROOT, 'node_modules', '.bin', isWin ? 'electron.cmd' : 'electron');
  const useShellForElectron = isWin && electronCmd.toLowerCase().endsWith('.cmd');
  // Electron-based terminals may export this for their own Node subprocesses.
  const env = { ...process.env, VIGIL_DEV_URL: devUrl };
  delete env.ELECTRON_RUN_AS_NODE;
  const appProc = spawn(electronCmd, ['.'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: useShellForElectron,
    env,
  });

  appProc.on('error', (err) => {
    cleanup();
    console.error(err);
    process.exit(1);
  });

  appProc.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
