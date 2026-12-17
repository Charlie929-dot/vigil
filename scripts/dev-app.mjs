import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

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

function runSync(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: isWin });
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
  await runSync(npmCmd, ['run', 'build:electron']);

  console.log('[VIGIL] Starting Vite dev server on http://127.0.0.1:4173...');
  const vite = spawn(npmCmd, ['run', 'dev'], { cwd: ROOT, stdio: 'inherit', shell: isWin });

  const cleanup = () => {
    if (!vite.killed) vite.kill();
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await waitForUrl('http://127.0.0.1:4173');
  console.log('[VIGIL] Launching Electron desktop app...');
  const electronBin = path.join(ROOT, 'node_modules', '.bin', isWin ? 'electron.cmd' : 'electron');
  const appProc = spawn(electronBin, ['.'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: isWin,
    env: {
      ...process.env,
      VIGIL_DEV_URL: 'http://127.0.0.1:4173',
    },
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
