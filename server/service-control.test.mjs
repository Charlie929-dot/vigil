import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { control } from './service-control.mjs';

it('isolates one data directory across CLI processes and authenticates stop and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-service-test-'));
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({
    enabled: true, backgroundService: true, companionPort: 0, dailyMinutes: 5,
    companionToken: 'm'.repeat(40),
  }));
  const children = [];
  function launch() {
    const child = spawn(process.execPath, ['server/index.mjs'], { timeout: 12000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], env: {
      ...process.env, VIGIL_DATA_DIR: dir, VIGIL_HOST: '127.0.0.1', VIGIL_PORT: '0',
      VIGIL_LOCAL_TRIAL: '1', VIGIL_REQUIRE_BACKGROUND: '1', VIGIL_QUIET_TOKENS: '1',
    } });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    children.push({ child, exited });
    return { child, exited };
  }
  async function ready({ child, exited }) {
    // Read only the bound address. Never log the banner, which contains a pairing code.
    const lines = createInterface({ input: child.stdout });
    for await (const line of lines) {
      const match = /^\s*HTTP API\s*:\s*http:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
      if (match) return Number(match[1]);
    }
    throw new Error('Guardian exited before reporting its address: ' + await exited);
  }
  try {
    const first = launch();
    const port = await ready(first);
    const status = () => control(dir, port, 'status');
    const { boot } = await status();
    expect(await launch().exited).toBe(1);
    expect((await status()).boot).toBe(boot);
    const post = (route, body) => fetch('http://127.0.0.1:' + port + route, {
      method: 'POST', headers: { Authorization: 'Bearer ' + 'm'.repeat(40) }, body: JSON.stringify(body),
    });
    expect((await post('/api/guardian/stop', {})).status).toBe(403);
    expect((await post('/api/companion', { action: 'query', id: 'test' })).status).toBe(404);
    await control(dir, port, 'stop');
    expect(await first.exited).toBe(0);
    const second = launch();
    const restartedPort = await ready(second);
    expect((await control(dir, restartedPort, 'status')).boot).not.toBe(boot);
    await control(dir, restartedPort, 'stop');
    expect(await second.exited).toBe(0);
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(children.map(entry => entry.exited));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
