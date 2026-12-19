import { expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVigilServer } from './index.mjs';
import { control } from './service-control.mjs';

it.each(['local','cloud'])('isolates one %s data directory across CLI processes and authenticates stop and restart', async (inference) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-service-test-'));
  const fixture = createVigilServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const { port } = await fixture.start();
  await fixture.stop();
  const cloud = inference === 'cloud';
  const url = cloud ? 'https://test.invalid/v1/chat/completions' : 'http://127.0.0.1:1/v1/chat/completions';
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({
    enabled: true, backgroundService: true, companionPort: 0, model: 'unused', dailyMinutes: 5,
    url, inference, companionToken: 'm'.repeat(40),
  }));
  const children = [];
  function launch(p = port) {
    const child = spawn(process.execPath, ['server/index.mjs'], { stdio: [cloud ? 'pipe' : 'ignore', 'ignore', 'ignore'], env: {
      ...process.env, VIGIL_GUARDIAN_PIPE: cloud ? '1' : '0', VIGIL_DATA_DIR: dir, VIGIL_HOST: '127.0.0.1', VIGIL_PORT: String(p),
      VIGIL_LOCAL_TRIAL: '1', VIGIL_REQUIRE_BACKGROUND: '1', VIGIL_QUIET_TOKENS: '1',
    } });
    if (cloud) child.stdin.end(JSON.stringify({url, key: 'simulated-pipe-secret'}));
    children.push(child);
    return new Promise(resolve => child.once('exit', resolve));
  }
  const status = () => control(dir, port, 'status');
  const ready = () => vi.waitFor(async () => expect((await status()).background).toBe(true), { timeout: 4000 });
  try {
    const first = launch();
    await ready();
    const { boot } = await status();
    expect(fs.readFileSync(path.join(dir, 'state.json'),'utf8')).not.toContain('simulated-pipe-secret');
    expect(await launch(0)).not.toBe(0);
    expect((await status()).boot).toBe(boot);
    const post = (route, body) => fetch('http://127.0.0.1:' + port + route, {
      method: 'POST', headers: { Authorization: 'Bearer ' + 'm'.repeat(40) }, body: JSON.stringify(body),
    });
    expect((await post('/api/guardian/stop', {})).status).toBe(403);
    expect((await post('/api/companion', { action: 'query', id: 'test' })).status).toBe(404);
    await control(dir, port, 'stop');
    expect(await first).toBe(0);
    const second = launch();
    await ready();
    expect((await status()).boot).not.toBe(boot);
    await control(dir, port, 'stop');
    expect(await second).toBe(0);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
