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
