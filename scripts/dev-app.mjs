import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const DEV_HOST = '127.0.0.1';
const DEV_PORT = 4173;
const DEV_URL = `http://${DEV_HOST}:${DEV_PORT}`;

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

async function isPortInUse(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (inUse) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForUrl(url, timeoutMs = 15000, childExit = () => null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exitCode = childExit();
    if (exitCode !== null) {
      throw new Error(`Vite exited before becoming ready (exit code ${exitCode}); Electron was not started.`);
    }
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

  if (await isPortInUse(DEV_HOST, DEV_PORT)) {
    throw new Error(
      `[VIGIL] 端口 ${DEV_PORT} 已被占用，可能是旧工作树或上次未退出的开发服务；` +
        `为避免连接到旧代码，请先结束占用进程再重试（Windows: Get-NetTCPConnection -LocalPort ${DEV_PORT} -State Listen）。`,
    );
  }

  console.log('[VIGIL] Ensuring native Windows watcher is built...');
  await runSync(process.execPath, [path.join(ROOT, 'scripts', 'build-watcher.mjs'), '--if-needed']);

  console.log('[VIGIL] Compiling Electron main & preload...');
  await runSync(npmCmd, ['run', 'build:electron'], { shell: isWin });

  console.log(`[VIGIL] Starting Vite dev server on ${DEV_URL}...`);
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const vite = fs.existsSync(viteBin)
    ? spawn(process.execPath, [viteBin, '--port', String(DEV_PORT)], { cwd: ROOT, stdio: 'inherit', shell: false })
    : spawn(npmCmd, ['run', 'dev'], { cwd: ROOT, stdio: 'inherit', shell: isWin });

  let viteExitCode = null;
  vite.once('exit', (code) => {
    viteExitCode = code ?? -1;
  });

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
    await waitForUrl(DEV_URL, 15000, () => viteExitCode);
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
