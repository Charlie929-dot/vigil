import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { toolBindings } from './toolBindings';

it('round-trips each writable toolbox policy in Chromium', async () => {
  const server = await createServer({
    mode: 'toolbox-test',
    cacheDir: '.vite/toolbox-test',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw Error('No test server port');
    const { stdout } = await promisify(execFile)('python', ['scripts/toolbox-smoke.py'], {
      env: { ...process.env, VIGIL_DEV_PORT: String(address.port), PYTHONUTF8: '1' },
      timeout: 150000,
    });
    const writable = Object.entries(toolBindings)
      .filter(([, policy]) => policy.inject !== 'none' || policy.take !== 'none')
      .map(([name]) => name).sort();
    expect(JSON.parse(stdout)).toEqual(writable);
  } finally {
    await server.close();
  }
}, 180000);
