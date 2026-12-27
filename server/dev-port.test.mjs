import fs from 'node:fs';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEV_PORT,
  DEV_HOST,
  findFreePort,
  isPortInUse,
  preferredDevPort,
} from '../scripts/dev-port.mjs';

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
      expect(await isPortInUse(DEV_HOST, start)).toBe(true);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('leaves port selection to Vite and never cleans up an existing preview', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts.predev).toBeUndefined();
    const launcher = fs.readFileSync(new URL('../scripts/dev-app.mjs', import.meta.url), 'utf8');
    expect(launcher).toContain('findFreePort(DEV_HOST, preferredPort)');
    expect(launcher).not.toContain('cleanupDevPort');
  });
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
