import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DEV_PORT,
  DEV_HOST,
  cleanupDevPort,
  findFreePort,
  isPortInUse,
  isViteDevProcess,
  listeningPids,
  preferredDevPort,
} from '../scripts/dev-port.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPort(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortInUse(DEV_HOST, port)) return true;
    await delay(50);
  }
  return false;
}

const cleanupTargets = [];
afterEach(() => {
  for (const child of cleanupTargets.splice(0)) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
});

function spawnListener(scriptPath, port) {
  const child = spawn(process.execPath, [scriptPath, String(port)], { stdio: 'ignore', windowsHide: true });
  cleanupTargets.push(child);
  return child;
}

describe('dev port selection', () => {
  it('prefers 4173 and ignores invalid overrides', () => {
    expect(preferredDevPort({})).toBe(DEFAULT_DEV_PORT);
    expect(preferredDevPort({ VIGIL_DEV_PORT: '4200' })).toBe(4200);
    expect(preferredDevPort({ VIGIL_DEV_PORT: 'abc' })).toBe(DEFAULT_DEV_PORT);
    expect(preferredDevPort({ VIGIL_DEV_PORT: '70000' })).toBe(DEFAULT_DEV_PORT);
  });

  it('skips an occupied port and returns the next free one', async () => {
    const start = await findFreePort(DEV_HOST, 46100);
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen({ host: DEV_HOST, port: start, exclusive: true }, resolve));
    try {
      const next = await findFreePort(DEV_HOST, start);
      expect(next).toBeGreaterThan(start);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('recognizes only Vite dev servers as cleanup targets', () => {
    expect(
      isViteDevProcess(
        '"node" "C:\\Users\\HP\\.t3\\worktrees\\vigil\\t3-demo\\node_modules\\.bin\\..\\vite\\bin\\vite.js" --port 4173',
      ),
    ).toBe(true);
    expect(isViteDevProcess('node /home/me/vigil/node_modules/vite/bin/vite.js --port 4173')).toBe(true);
    expect(isViteDevProcess('node server/index.mjs')).toBe(false);
    expect(isViteDevProcess('C:\\Program Files\\VIGIL\\VIGIL.exe')).toBe(false);
    expect(isViteDevProcess('python -m http.server 4173')).toBe(false);
    expect(isViteDevProcess('')).toBe(false);
  });

  it('leaves a non-Vite listener untouched and reports it as skipped', async () => {
    const port = await findFreePort(DEV_HOST, 46200);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-non-vite-'));
    const script = path.join(dir, 'server.cjs');
    fs.writeFileSync(script, "require('net').createServer().listen(Number(process.argv[2]), '127.0.0.1');");
    const child = spawnListener(script, port);
    expect(await waitForPort(port)).toBe(true);
    expect(listeningPids(port)).toContain(child.pid);

    const logs = [];
    const result = await cleanupDevPort({ port, log: (line) => logs.push(line) });
    expect(result.killed).toEqual([]);
    expect(result.skipped.map((entry) => entry.pid)).toContain(child.pid);
    expect(logs).toEqual([]);
    expect(child.exitCode).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }, 15000);

  it('terminates a Vite-like dev server holding the port', async () => {
    const port = await findFreePort(DEV_HOST, 46300);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-vite-'));
    const viteBin = path.join(dir, 'vite', 'bin');
    fs.mkdirSync(viteBin, { recursive: true });
    const script = path.join(viteBin, 'vite.js');
    fs.writeFileSync(script, "require('net').createServer().listen(Number(process.argv[2]), '127.0.0.1');");
    const child = spawnListener(script, port);
    expect(await waitForPort(port)).toBe(true);

    const logs = [];
    const result = await cleanupDevPort({ port, log: (line) => logs.push(line) });
    expect(result.killed.map((entry) => entry.pid)).toContain(child.pid);
    expect(result.skipped).toEqual([]);
    expect(logs.some((line) => line.includes(`PID ${child.pid}`))).toBe(true);
    await delay(100);
    expect(await isPortInUse(DEV_HOST, port)).toBe(false);
  }, 15000);
});

it('isolates the desktop checkout before locking and keeps the installed watchdog out of dev', () => {
  const main = fs.readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  const launcher = fs.readFileSync(new URL('../scripts/dev-app.mjs', import.meta.url), 'utf8');
  expect(launcher).toContain('delete env.ELECTRON_RUN_AS_NODE');
  const beforeLock = main.slice(0, main.indexOf('app.requestSingleInstanceLock()'));
  expect(beforeLock).toContain("app.isPackaged ? '' : createHash");
  expect(beforeLock).toContain("app.setPath('userData', profile)");
  expect(beforeLock).toContain("app.setPath('sessionData', profile)");
  for (const name of ['refreshWatchdogStatus', 'installWatchdog', 'ensureWatchdogAutoInstalled']) {
    const body = main.split('function ' + name + '(')[1];
    expect(body.split('\n')[1]).toContain('if (!app.isPackaged');
  }
});
