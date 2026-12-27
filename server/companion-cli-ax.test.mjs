import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createVigilServer } from './index.mjs';

const execFileAsync = promisify(execFile);
const adapterPath = fileURLToPath(new URL('./companion-mcp.mjs', import.meta.url));
const dirs = [];
const servers = [];

async function setupPairedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-cli-ax-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({
    enabled: true,
    companionEnabled: true,
    companionPort: 0,
  }));
  const srv = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, localTrial: false });
  servers.push(srv);
  const { url } = await srv.start();
  const adminToken = srv.store.state.adminToken;
  const code = srv.store.ensureValidPairingCode().code;
  const { deviceToken } = await fetch(url + '/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'CLI-Test-PC' }),
    redirect: 'error',
  }).then(r => r.json());
  const adminHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + adminToken,
    'X-Device-Token': deviceToken,
  };
  const inviteRes = await fetch(url + '/api/guardian/companions', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'invite', name: 'CLI助手', transport: 'mcp' }),
    redirect: 'error',
  }).then(r => r.json());
  const env = JSON.parse(inviteRes.prompt).mcpServers['vigil-companion'].env;
  const claim = await fetch(env.VIGIL_SERVER_URL + '/api/companion/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.VIGIL_COMPANION_INVITE },
    body: JSON.stringify({ action: 'claim', name: 'CLI助手' }),
    redirect: 'error',
  }).then(r => r.json());
  const sessions = await fetch(url + '/api/guardian/companions', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'list' }),
    redirect: 'error',
  }).then(r => r.json());
  const pending = sessions.pending.find(s => s.code === claim.code);
  await fetch(url + '/api/guardian/companions', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'approve', id: pending.id, ruleScope: 'collab', emergency: true }),
    redirect: 'error',
  });
  const polled = await fetch(env.VIGIL_SERVER_URL + '/api/companion/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + claim.session },
    body: JSON.stringify({ action: 'poll' }),
    redirect: 'error',
  }).then(r => r.json());
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-cli-profile-'));
  dirs.push(profileDir);
  return {
    env: {
      ...process.env,
      VIGIL_SERVER_URL: env.VIGIL_SERVER_URL,
      VIGIL_COMPANION_TOKEN: polled.token,
      VIGIL_COMPANION_NAME: 'CLI助手',
      VIGIL_COMPANION_PROFILE: path.join(profileDir, 'profile.json'),
    },
  };
}

afterEach(async () => {
  while (servers.length) await servers.pop().stop();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('companion CLI semantic aliases & structured error preservation', () => {
  it('accepts semantic aliases like vigil_status in --call and rejects unknown actions fail-closed', async () => {
    const { env } = await setupPairedEnv();
    const { stdout } = await execFileAsync(process.execPath, [adapterPath, '--call', JSON.stringify({ action: 'vigil_status' })], { env });
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.result.permissions).toMatchObject({ ruleScope: 'collab', emergency: true });

    let failed;
    try {
      await execFileAsync(process.execPath, [adapterPath, '--call', JSON.stringify({ action: 'vigil_not_real' })], { env });
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeTruthy();
    const errOut = JSON.parse(failed.stdout.trim());
    expect(errOut.ok).toBe(false);
  });

  it('preserves structured error details (code & currentDigest) through --call on 409 conflicts', async () => {
    const { env } = await setupPairedEnv();
    let failed;
    try {
      await execFileAsync(
        process.execPath,
        [adapterPath, '--call', JSON.stringify({
          action: 'vigil_propose_rules',
          baseDigest: 'stale-digest',
          patch: { dailyLimitMinutes: 45 },
          reason: '测试冲突回执',
        })],
        { env },
      );
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeTruthy();
    const errOut = JSON.parse(failed.stdout.trim());
    expect(errOut.ok).toBe(false);
    expect(errOut.details).toMatchObject({
      code: 'CONFLICT_DIGEST',
      retryable: true,
    });
    expect(typeof errOut.details.currentDigest).toBe('string');
    expect(errOut.details.currentDigest.length).toBeGreaterThan(10);
  });
});
