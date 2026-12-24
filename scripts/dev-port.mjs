import { execFileSync } from 'node:child_process';
import net from 'node:net';

export const DEV_HOST = '127.0.0.1';
export const DEFAULT_DEV_PORT = 4173;
export const DEV_SERVER_FILE = '.vigil-dev-server.json';

export function preferredDevPort(env = process.env) {
  const raw = env.VIGIL_DEV_PORT;
  if (!raw) return DEFAULT_DEV_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return DEFAULT_DEV_PORT;
  return port;
}

export function isPortInUse(host, port, timeoutMs = 400) {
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

function canBindPort(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function findFreePort(host = DEV_HOST, start = DEFAULT_DEV_PORT, maxTries = 50) {
  const end = Math.min(start + maxTries - 1, 65535);
  for (let port = start; port <= end; port += 1) {
    if (await canBindPort(host, port)) return port;
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const actual = server.address();
      const port = typeof actual === 'object' && actual ? actual.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('Unable to allocate a free port'))));
    });
  });
}

export function listeningPids(port) {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue;
        if (parts[3].toUpperCase() !== 'LISTENING') continue;
        const match = parts[1].match(/:(\d+)$/);
        if (!match || Number(match[1]) !== port) continue;
        const pid = Number(parts[4]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      return [...pids];
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 });
    return [...new Set(out.split(/\s+/).filter(Boolean).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))];
  } catch {
    return [];
  }
}

export function processCommand(pid) {
  try {
    if (process.platform === 'win32') {
      const script = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      return out.replace(/^\uFEFF/, '').trim();
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch {
    return '';
  }
}

// Matches only Vite dev/preview servers run by node (including old worktrees),
// so cleanup never kills unrelated services that happen to share the port.
export function isViteDevProcess(command) {
  if (!command) return false;
  const isNode = /(?:^|[\s"'\\/])node(?:\.exe)?(?=["'\s]|$)/i.test(command);
  if (!isNode) return false;
  return /(?:^|[\s"'\\/])vite(?:\.js|\.mjs|\.cmd)?(?=["'\s\\/]|$)/i.test(command);
}

export function killProcessTree(pid) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    return true;
  } catch {
    return false;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function cleanupDevPort({ port, host = DEV_HOST, log = console.log } = {}) {
  const target = port ?? preferredDevPort();
  const killed = [];
  const skipped = [];
  for (const pid of listeningPids(target)) {
    if (pid === process.pid) continue;
    const command = processCommand(pid);
    if (!isViteDevProcess(command)) {
      skipped.push({ pid, command });
      continue;
    }
    if (killProcessTree(pid)) {
      killed.push({ pid, command });
      log(`[dev] 已结束占用端口 ${target} 的旧 Vite 进程 PID ${pid}`);
    } else {
      skipped.push({ pid, command });
    }
  }
  if (killed.length) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (await isPortInUse(host, target))) {
      await delay(100);
    }
  }
  return { port: target, killed, skipped };
}
