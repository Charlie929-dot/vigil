import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

function killProcessTree(proc) {
  if (!proc || proc.killed || !proc.pid) return;
  if (isWin) {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

async function waitForUrl(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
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

  console.log('[VIGIL] Starting Vite dev server on http://127.0.0.1:4173...');
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const vite = fs.existsSync(viteBin)
    ? spawn(process.execPath, [viteBin, '--port', '4173'], { cwd: ROOT, stdio: 'inherit', shell: false })
    : spawn(npmCmd, ['run', 'dev'], { cwd: ROOT, stdio: 'inherit', shell: isWin });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    killProcessTree(vite);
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
    await waitForUrl('http://127.0.0.1:4173');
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
  const appProc = spawn(electronCmd, ['.'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: useShellForElectron,
    env: {
      ...process.env,
      VIGIL_DEV_URL: 'http://127.0.0.1:4173',
    },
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
