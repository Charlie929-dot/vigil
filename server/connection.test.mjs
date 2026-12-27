import { it, expect, vi } from 'vitest';
import { createCompanions, fillBootstrapTemplate } from './companion.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function runClaimProcess(env) {
  return new Promise(resolve => {
    const childEnv = { ...process.env, ...env };
    for (const key of Object.keys(childEnv)) {
      if (childEnv[key] === undefined) delete childEnv[key];
    }
    const child = spawn(process.execPath, ['server/companion-mcp.mjs', '--claim'], {
      env: childEnv,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

it('gates reverse pairing, limits pending requests, and invalidates route probes on revocation', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const forwarded = [];
  const service = createCompanions(store, { companionEnabled:true, companionPort:0 }, (input) => {
    forwarded.push(input);
    return {};
  }, () => {});
  await service.start();
  const manage = (action, id) => service.manage({action,id});
  const url = manage('list').localUrl;
  const random = () => crypto.randomBytes(32).toString('base64url');
  async function post(action, key = random(), nonce) {
    const response = await fetch(url + '/api/companion/pair', {
      method:'POST', redirect:'error', headers:{Authorization:'Bearer ' + key},
      body:JSON.stringify({action,name:'test',nonce}),
    });
    return response.json();
  }
  try {
    expect((await manage('verify_local')).localUrl).toBe(url);
    expect((await post('join')).ok).toBe(false);
    manage('open_join');
    const first = await post('join');
    expect(first.code).toMatch(/^\d{6}$/);
    await post('join'); await post('join');
    expect((await post('join')).ok).toBe(false);
    const id = manage('list').pending[0].id;
    manage('approve',id);
    const {token} = await post('poll',first.session);
    expect((await post('poll',first.session)).ok).toBe(false);
    expect(manage('close_join').pending).toHaveLength(0);
    expect(manage('list').active[0].goals).toBe(false);
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const hint = crypto.createHash('sha256').update('route:' + hash).digest('base64url');
    const nonce = random();
    expect((await post('probe',hint,nonce)).proof).toBe(
      crypto.createHmac('sha256',hash).update('route:' + nonce).digest('hex'));
    expect((await post('status',hint)).ok).toBe(false);
    expect((await post('status',token)).ok).toBe(true);
    expect(manage('list').active[0].lastSeen).toBeGreaterThan(0);
    const seenBefore = manage('list').active[0].lastSeen;
    await new Promise(resolve => setTimeout(resolve, 20));
    const child = spawn(process.execPath,['server/companion-mcp.mjs'], {
      env:{ VIGIL_SERVER_URL:'http://127.0.0.1:1', VIGIL_COMPANION_ROUTES:url, VIGIL_COMPANION_TOKEN:token },
    });
    try {
      for (let i = 0; i < 40 && manage('list').active[0].lastSeen <= seenBefore; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const firstBeat = manage('list').active[0].lastSeen;
      expect(firstBeat).toBeGreaterThan(seenBefore);
      for (let i = 0; i < 600 && manage('list').active[0].lastSeen <= firstBeat; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(manage('list').active[0].lastSeen).toBeGreaterThan(firstBeat);
      const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
      async function call(args = { action: 'pair' }) {
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
          params:{name:'vigil_request',arguments:args}})+'\n');
        return JSON.parse((await lines.next()).value).result;
      }
      expect(JSON.parse((await call()).content[0].text).route).toBe(url);
      const expectation = {
        action: 'set_goal_expectation', id: 'exp_1', goalId: 'g-1', baseRevision: 1,
        expectedApps: ['code'], expectedAppGroupId: 'study', expectedDomains: ['mooc.example'],
      };
      expect((await call(expectation)).isError).toBe(true);
      expect(forwarded).not.toContainEqual(expectation);
      manage('enable_goals',id);
      expect(JSON.parse((await call(expectation)).content[0].text)).toEqual({ result: {} });
      expect(forwarded).toContainEqual(expectation);
      manage('revoke',id);
      expect((await call()).isError).toBe(true);
    } finally { child.stdin.end(); child.kill(); }
    expect((await post('probe',hint,nonce)).ok).toBe(false);
  } finally { service.stop(); }
}, 20000);

it('sends HTTPS Serve requests through an HTTP CONNECT proxy when configured', async () => {
  let seen = '';
  const proxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxy.on('connection', (socket) => socket.on('error', () => {}));
  proxy.on('connect', (req, socket) => {
    seen = req.url || '';
    socket.on('error', () => {});
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    env: {
      ...process.env,
      VIGIL_SERVER_URL: 'https://proxy-check.ts.net',
      VIGIL_COMPANION_TOKEN: 'a'.repeat(43),
      VIGIL_PROXY: `http://127.0.0.1:${proxy.address().port}`,
    },
  });
  try {
    for (let i = 0; i < 80 && !seen; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen).toBe('proxy-check.ts.net:443');
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else { child.once('close', resolve); setTimeout(resolve, 500).unref?.(); }
    });
    proxy.closeAllConnections?.();
    await new Promise(resolve => proxy.close(() => resolve()));
  }
});

it('binds a per-assistant recovery key for rebuilt instances and attaches it after token pairing', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({ targets: [] }), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const random = () => crypto.randomBytes(32).toString('base64url');
  const request = async (path, key, body) => (await fetch(url + path, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
  try {
    // Pairing with a recovery key registers both credentials for the approved assistant.
    service.manage({ action: 'open_join' });
    const recovery = random();
    const joined = await request('/api/companion/pair', random(), { action: 'join', name: 'Muse', recoveryKey: recovery });
    expect(joined.ok).toBe(true);
    service.manage({ action: 'approve', id: service.manage({ action: 'list' }).pending[0].id });
    const { token } = await request('/api/companion/pair', joined.session, { action: 'poll' });
    expect((await request('/api/companion/pair', recovery, { action: 'status' })).status).toBe('paired');
    expect((await request('/api/companion', recovery, { action: 'targets' })).ok).toBe(true);
    const hash = crypto.createHash('sha256').update(recovery).digest('hex');
    const hint = crypto.createHash('sha256').update('route:' + hash).digest('base64url');
    const nonce = random();
    expect((await request('/api/companion/pair', hint, { action: 'probe', nonce })).proof).toBe(
      crypto.createHmac('sha256', hash).update('route:' + nonce).digest('hex'));
    const peerId = service.manage({ action: 'list' }).active[0].id;
    service.manage({ action: 'revoke', id: peerId });
    expect((await request('/api/companion/pair', recovery, { action: 'status' })).ok).toBe(false);
    expect((await request('/api/companion/pair', token, { action: 'status' })).ok).toBe(false);

    // An assistant paired by token can attach a recovery key on its next status call.
    service.manage({ action: 'open_join' });
    const second = await request('/api/companion/pair', random(), { action: 'join', name: 'OldPair' });
    service.manage({ action: 'approve', id: service.manage({ action: 'list' }).pending[0].id });
    const old = await request('/api/companion/pair', second.session, { action: 'poll' });
    const attached = random();
    expect((await request('/api/companion/pair', old.token, { action: 'status', recoveryKey: attached })).status).toBe('paired');
    expect((await request('/api/companion/pair', attached, { action: 'status' })).status).toBe('paired');
    expect((await request('/api/companion/pair', old.token, { action: 'status' })).status).toBe('paired');
  } finally {
    service.stop();
  }
});

it('reloads a rotated proxy credential file after HTTP proxy authentication fails', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-proxy-file-'));
  const proxyFile = path.join(dir, 'proxy');
  const oldAuth = 'Basic ' + Buffer.from('old:pass').toString('base64');
  const newAuth = 'Basic ' + Buffer.from('new:secret').toString('base64');
  const seen = [];
  let port = 0;
  const proxy = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on('connection', socket => socket.on('error', () => {}));
  proxy.on('connect', (req, socket) => {
    seen.push(req.headers['proxy-authorization'] || '');
    if (req.headers['proxy-authorization'] !== newAuth) {
      fs.writeFileSync(proxyFile, `http://new:secret@127.0.0.1:${port}`);
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
      return;
    }
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  port = proxy.address().port;
  fs.writeFileSync(proxyFile, `http://old:pass@127.0.0.1:${port}`);
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    env: {
      ...process.env,
      VIGIL_SERVER_URL: 'https://rotate-check.ts.net',
      VIGIL_COMPANION_TOKEN: 'a'.repeat(43),
      VIGIL_PROXY_FILE: proxyFile,
    },
  });
  try {
    for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen[0]).toBe(oldAuth);
    expect(seen[1]).toBe(newAuth);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else { child.once('close', resolve); setTimeout(resolve, 500).unref?.(); }
    });
    proxy.closeAllConnections?.();
    await new Promise(resolve => proxy.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


it('reloads a rotated credential file without restarting the adapter', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const random = () => crypto.randomBytes(32).toString('base64url');
  const request = async (path, key, body) => (await fetch(url + path, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
  const pairPeer = async (name) => {
    service.manage({ action: 'open_join' });
    const joined = await request('/api/companion/pair', random(), { action: 'join', name });
    const pending = service.manage({ action: 'list' }).pending.find(item => item.name === name);
    service.manage({ action: 'approve', id: pending.id });
    const { token } = await request('/api/companion/pair', joined.session, { action: 'poll' });
    return { id: pending.id, token };
  };
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-token-file-'));
  const tokenFile = path.join(dir, 'token');
  const first = await pairPeer('First');
  fs.writeFileSync(tokenFile, first.token);
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    env: { ...process.env, VIGIL_SERVER_URL: url, VIGIL_COMPANION_TOKEN_FILE: tokenFile },
  });
  const seen = id => service.manage({ action: 'list' }).active.find(peer => peer.id === id)?.lastSeen;
  try {
    for (let i = 0; i < 100 && !seen(first.id); i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen(first.id)).toBeGreaterThan(0);
    const second = await pairPeer('Second');
    fs.writeFileSync(tokenFile, second.token);
    for (let i = 0; i < 400 && !seen(second.id); i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen(second.id)).toBeGreaterThan(0);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else { child.once('close', resolve); setTimeout(resolve, 500).unref?.(); }
    });
    service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it('uses an environment proxy only as a fallback when direct Tailscale lookup fails', async () => {
  let seen = '';
  const proxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxy.on('connection', socket => socket.on('error', () => {}));
  proxy.on('connect', (req, socket) => {
    seen = req.url || '';
    socket.on('error', () => {});
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    env: {
      ...process.env,
      VIGIL_SERVER_URL: 'https://fallback-check.ts.net',
      VIGIL_COMPANION_TOKEN: 'b'.repeat(43),
      HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      https_proxy: '',
      HTTP_PROXY: '',
      http_proxy: '',
      NO_PROXY: '',
      no_proxy: '',
      VIGIL_PROXY: '',
      VIGIL_PROXY_FILE: '',
    },
  });
  try {
    for (let i = 0; i < 200 && !seen; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen).toBe('fallback-check.ts.net:443');
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else { child.once('close', resolve); setTimeout(resolve, 500).unref?.(); }
    });
    proxy.closeAllConnections?.();
    await new Promise(resolve => proxy.close(() => resolve()));
  }
}, 15000);

it('claims once with --claim, prints the code, and ignores inherited token env', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-claim-'));
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const token = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const script = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + token },
    })).text();
    const profileKey = /PROFILE_KEY='([A-Za-z0-9_-]{43})'/.exec(script)[1];
    const profileDir = path.join(temp, 'profile');
    const env = {
      HOME: temp,
      USERPROFILE: temp,
      VIGIL_SERVER_URL: url,
      VIGIL_COMPANION_INVITE: token,
      VIGIL_COMPANION_NAME: 'Muse',
      VIGIL_COMPANION_PROFILE_KEY: profileKey,
      VIGIL_COMPANION_PROFILE_DIR: profileDir,
      VIGIL_COMPANION_TOKEN: crypto.randomBytes(32).toString('base64url'),
      VIGIL_COMPANION_TOKEN_FILE: '',
      VIGIL_COMPANION_JOIN: '',
    };
    const first = await runClaimProcess(env);
    expect(first.code).toBe(0);
    expect(first.stdout.trim()).toMatch(/^\d{6}$/);
    expect(first.stderr).toBe('');
    const pending = service.manage({ action: 'list' }).pending[0];
    expect(first.stdout.trim()).toBe(pending.code);
    expect(fs.readdirSync(profileDir)).toHaveLength(1);

    const second = await runClaimProcess(env);
    expect(second.code).toBe(0);
    expect(second.stdout.trim()).toBe(pending.code);

    const approved = service.manage({ action: 'approve', id: pending.id });
    expect(approved.pending.find(item => item.id === pending.id)?.status).toBe('approved');
    const third = await runClaimProcess(env);
    expect(third.code).toBe(0);
    expect(third.stdout.trim()).toBe('');
  } finally {
    service.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 15000);

it('fails --claim without printing a code for an invalid invitation', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-claim-bad-'));
  try {
    const result = await runClaimProcess({
      HOME: temp,
      USERPROFILE: temp,
      VIGIL_SERVER_URL: url,
      VIGIL_COMPANION_INVITE: crypto.randomBytes(32).toString('base64url'),
      VIGIL_COMPANION_NAME: 'Muse',
      VIGIL_COMPANION_PROFILE_KEY: crypto.randomBytes(32).toString('base64url'),
      VIGIL_COMPANION_PROFILE_DIR: path.join(temp, 'profile'),
      VIGIL_COMPANION_TOKEN: '',
      VIGIL_COMPANION_TOKEN_FILE: '',
      VIGIL_COMPANION_JOIN: '',
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout.trim()).toBe('');
    expect(result.stderr).toContain('无效或已过期的配对请求');
    expect(result.stderr).toContain('401');
  } finally {
    service.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 15000);

it('refuses --claim without a usable profile or writable cache before claiming', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-claim-profile-'));
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const token = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const noKey = await runClaimProcess({
      HOME: temp,
      USERPROFILE: temp,
      VIGIL_SERVER_URL: url,
      VIGIL_COMPANION_INVITE: token,
      VIGIL_COMPANION_NAME: 'Muse',
      VIGIL_COMPANION_PROFILE_KEY: undefined,
      VIGIL_COMPANION_PROFILE_DIR: path.join(temp, 'profile'),
      VIGIL_COMPANION_TOKEN: '',
      VIGIL_COMPANION_TOKEN_FILE: '',
      VIGIL_COMPANION_JOIN: '',
    });
    expect(noKey.code).not.toBe(0);
    expect(noKey.stdout.trim()).toBe('');
    expect(noKey.stderr).toContain('配对缓存不可用');
    expect(service.manage({ action: 'list' }).pending).toHaveLength(0);

    const blocked = path.join(temp, 'blocked');
    fs.writeFileSync(blocked, 'not a directory');
    const noWrite = await runClaimProcess({
      HOME: temp,
      USERPROFILE: temp,
      VIGIL_SERVER_URL: url,
      VIGIL_COMPANION_INVITE: token,
      VIGIL_COMPANION_NAME: 'Muse',
      VIGIL_COMPANION_PROFILE_KEY: crypto.randomBytes(32).toString('base64url'),
      VIGIL_COMPANION_PROFILE_DIR: blocked,
      VIGIL_COMPANION_TOKEN: '',
      VIGIL_COMPANION_TOKEN_FILE: '',
      VIGIL_COMPANION_JOIN: '',
    });
    expect(noWrite.code).not.toBe(0);
    expect(noWrite.stdout.trim()).toBe('');
    expect(noWrite.stderr).toContain('无法写入本地配对缓存');
    expect(service.manage({ action: 'list' }).pending).toHaveLength(0);

    const corruptDir = path.join(temp, 'corrupt');
    fs.mkdirSync(corruptDir);
    const corruptKey = crypto.randomBytes(32).toString('base64url');
    const cacheName = crypto.createHash('sha256')
      .update(Buffer.from(corruptKey, 'base64url')).digest('hex') + '.bin';
    fs.writeFileSync(path.join(corruptDir, cacheName), 'broken');
    const corrupt = await runClaimProcess({
      HOME: temp,
      USERPROFILE: temp,
      VIGIL_SERVER_URL: url,
      VIGIL_COMPANION_INVITE: token,
      VIGIL_COMPANION_NAME: 'Muse',
      VIGIL_COMPANION_PROFILE_KEY: corruptKey,
      VIGIL_COMPANION_PROFILE_DIR: corruptDir,
      VIGIL_COMPANION_TOKEN: '',
      VIGIL_COMPANION_TOKEN_FILE: '',
      VIGIL_COMPANION_JOIN: '',
    });
    expect(corrupt.code).not.toBe(0);
    expect(corrupt.stdout.trim()).toBe('');
    expect(corrupt.stderr).toContain('配对缓存无法读取');
    expect(service.manage({ action: 'list' }).pending).toHaveLength(0);
  } finally {
    service.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 15000);

it('keeps service installation unprivileged and refuses root execution from user-writable dirs', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const script = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + invite },
    })).text();
    expect(script).not.toMatch(/\bsudo\b/);
    expect(script).toContain('systemctl --user');
    expect(script).toContain('safe_root_dir');
    expect(script).toContain("stat -c '%u %a'");
    expect(script).toContain('safe_root_file');
    expect(script).toContain('CURRENT_UID=$(id -u 2>/dev/null)');
    expect(script).toContain('p=$(dirname -- "$p") || return 1');
    expect(script).toContain('while [ -n "$p" ] && [ "$p" != "/" ] && [ "$p" != "//" ]');
    expect(script).toContain('NODE_DIR=$(dirname -- "$RESOLVED_NODE")');
    expect(script).toContain('拒绝以 root 运行位于用户可写目录或来源不明的 Node.js');
    expect(script).toContain("NODE_BIN='${NODE_QUOTED}'");
    expect(script).not.toContain('find "\\$p"');
    expect(script).not.toContain('grep -q .');
    expect(script).not.toContain('cp "\\$UNIT"');
    expect(script).toContain('VIGIL_UNIT');
    expect(script).toContain('for f in package.json companion-mcp.mjs');
    expect(script).toContain('用户');
    expect(script).toContain('WantedBy=default.target');
    expect(script).toContain('WantedBy=multi-user.target');
  } finally {
    service.stop();
  }
});

it('prints the bootstrap code before installing the service and uses an absolute profile dir', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const script = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + invite },
    })).text();
    expect(script).toContain('--claim');
    expect(script).not.toContain("sed -n 's/.*6 位数字");
    expect(script).not.toContain('while [ "$i" -lt 20 ]');
    expect(script).toContain("VIGIL_COMPANION_PROFILE_DIR='${DIR_QUOTED}/profile'");
    expect(script).toContain('DIR_EXEC=');
    expect(script).not.toContain('printf \'%s\' \\"\\$CURRENT_UID\\"');
    expect(script).not.toContain('$HOME/.vigil-companion/profile');
    expect(script).toContain('unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN');
    const claimIndex = script.indexOf('--claim');
    const printIndex = script.indexOf('请在 VIGIL 电脑端核对并确认 6 位数字');
    const installIndex = script.indexOf('sh "${DIR}/install-service.sh"');
    expect(claimIndex).toBeGreaterThan(-1);
    expect(printIndex).toBeGreaterThan(claimIndex);
    expect(installIndex).toBeGreaterThan(printIndex);
    expect(script).toContain('heartbeat.log');
    const rootIndex = script.indexOf('if [ "$CURRENT_UID" = "0" ]');
    const mkdirIndex = script.indexOf('mkdir -p "${DIR}/profile"');
    const fetchIndex = script.indexOf('fetch "${BASE}/api/companion/adapter/${f}"');
    expect(rootIndex).toBeGreaterThan(-1);
    expect(rootIndex).toBeLessThan(mkdirIndex);
    expect(rootIndex).toBeLessThan(fetchIndex);
    expect(rootIndex).toBeLessThan(claimIndex);
    expect(script).toContain('safe_root_file "$RESOLVED_NODE"');
    expect(script).toContain('RESOLVED_NODE=$(readlink -f -- "$NODE_BIN"');
  } finally {
    service.stop();
  }
});

it('normalizes bootstrap scripts to LF before serving', () => {
  const key = 'a'.repeat(43);
  const out = fillBootstrapTemplate(
    "#!/bin/sh\r\nBASE='__VIGIL_BASE__'\r\nNAME='__VIGIL_NAME__'\r\nKEY='__VIGIL_PROFILE_KEY__'\r\n",
    'http://127.0.0.1:1', 'Muse', key,
  );
  expect(out).not.toContain('\r');
  expect(out).toContain("BASE='http://127.0.0.1:1'");
  expect(out).toContain("NAME='Muse'");
  expect(out).toContain(`KEY='${key}'`);
});

it('serves a one-command bootstrap script, adapter bundle and CLI call mode', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, input => ({ echo: input.action }), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  const random = () => crypto.randomBytes(32).toString('base64url');
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    expect(prompt).toContain(`${url}/api/companion/bootstrap`);
    expect(prompt).toContain('--heartbeat');
    expect(prompt).toContain('vigil-call');
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const get = (path, key) => fetch(url + path, {
      headers: key ? { Authorization: 'Bearer ' + key } : {},
    });
    expect((await get('/api/companion/bootstrap')).status).toBe(401);
    const scriptResponse = await get('/api/companion/bootstrap', invite);
    expect(scriptResponse.status).toBe(200);
    const script = await scriptResponse.text();
    expect(script).not.toContain('\r');
    expect(script).toContain(`BASE='${url}'`);
    expect(script).toContain("NAME='Muse'");
    const profileKey = /PROFILE_KEY='([A-Za-z0-9_-]{43})'/.exec(script)[1];
    expect(script).not.toContain('__VIGIL_');
    expect((await get('/api/companion/adapter/package.json')).status).toBe(401);
    for (const file of ['package.json', 'companion-mcp.mjs', 'companion-profile.mjs', 'mcp-rpc.mjs', 'version.mjs', 'limits.js']) {
      const response = await get('/api/companion/adapter/' + file, invite);
      expect(response.status).toBe(200);
      if (file === 'package.json') expect(JSON.parse(await response.text())).toEqual({ type: 'module' });
      else expect((await response.text()).length).toBeGreaterThan(20);
    }

    // The downloaded adapter can claim with the generated recovery key, and the CLI
    // can call VIGIL using only that recovery key after a fresh instance loses its cache.
    const pair = async (key, body) => (await fetch(url + '/api/companion/pair', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })).json();
    const claim = await pair(invite, { action: 'claim', name: 'Muse', recoveryKey: profileKey });
    expect(claim.status).toBe('pending');
    expect((await get('/api/companion/bootstrap', invite)).status).toBe(401);
    const pending = service.manage({ action: 'list' }).pending[0];
    service.manage({ action: 'approve', id: pending.id });
    const approved = await pair(claim.session, { action: 'poll' });
    expect((await pair(profileKey, { action: 'status' })).status).toBe('paired');

    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-cli-'));
    const cli = (args, env) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['server/companion-mcp.mjs', '--call', args], {
        env: { ...process.env, HOME: freshHome, USERPROFILE: freshHome, ...env },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.on('data', chunk => { err += chunk; });
      child.on('close', code => resolve({ code, out, err }));
    });
    try {
      const direct = await cli(JSON.stringify({ action: 'pair' }), {
        VIGIL_SERVER_URL: url, VIGIL_COMPANION_TOKEN: approved.token,
      });
      expect(direct.code).toBe(0);
      expect(JSON.parse(direct.out)).toMatchObject({ ok: true, status: 'paired', name: 'Muse' });
      const recovered = await cli(JSON.stringify({ action: 'pair' }), {
        VIGIL_SERVER_URL: url, VIGIL_COMPANION_NAME: 'Muse', VIGIL_COMPANION_PROFILE_KEY: profileKey,
      });
      expect(recovered.code).toBe(0);
      expect(JSON.parse(recovered.out)).toMatchObject({ ok: true, status: 'paired', name: 'Muse' });
    } finally { fs.rmSync(freshHome, { recursive: true, force: true }); }
  } finally { service.stop(); }
}, 15000);

it('persists peer lastSeen and reportedRoute with throttling, rollback on save error, restore on restart, and flush on stop', async () => {
  let saveCalls = 0;
  let shouldThrow = false;
  const store = {
    state: {},
    save() {
      saveCalls += 1;
      if (shouldThrow) throw new Error('disk full');
    },
    clearDisciplinePeer() {},
  };
  let now = 1_700_000_000_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const service1 = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  try {
    await service1.start();
    const url = service1.manage({ action: 'list' }).localUrl;
    const random = () => crypto.randomBytes(32).toString('base64url');
    const post = async (key, body, route) => (await fetch(url + '/api/companion/pair', {
      method: 'POST', redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        ...(route ? { 'X-Vigil-Route': route } : {}),
      },
      body: JSON.stringify(body),
    })).json();

    service1.manage({ action: 'open_join' });
    const joined = await post(random(), { action: 'join', name: 'PersistPeer' });
    const pending = service1.manage({ action: 'list' }).pending[0];
    service1.manage({ action: 'approve', id: pending.id });
    const { token } = await post(joined.session, { action: 'poll' });
    const peer = store.state.companionPeers[0];
    const afterApproveSaves = saveCalls;

    // First heartbeat rollback when peer.lastSeen and peer.reportedRoute were previously undefined.
    shouldThrow = true;
    expect((await post(token, { action: 'status' }, 'loopback')).status).toBe('paired');
    expect(Object.hasOwn(peer, 'lastSeen')).toBe(false);
    expect(Object.hasOwn(peer, 'reportedRoute')).toBe(false);
    shouldThrow = false;

    // First successful heartbeat persists immediately.
    expect((await post(token, { action: 'status' }, 'loopback')).status).toBe('paired');
    expect(peer.lastSeen).toBe(now);
    expect(peer.reportedRoute).toBe('loopback');
    const afterFirstSave = saveCalls;

    // Second heartbeat within COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS with same route is throttled.
    now += 5_000;
    expect((await post(token, { action: 'status' }, 'loopback')).status).toBe('paired');
    expect(saveCalls).toBe(afterFirstSave);
    expect(peer.lastSeen).toBe(1_700_000_000_000);
    expect(service1.manage({ action: 'list' }).active[0].lastSeen).toBe(now);

    // Route change persists immediately even within interval.
    now += 1_000;
    expect((await post(token, { action: 'status' }, 'serve')).status).toBe('paired');
    expect(saveCalls).toBe(afterFirstSave + 1);
    expect(peer.lastSeen).toBe(now);
    expect(peer.reportedRoute).toBe('serve');

    // store.save() error rolls back in-memory peer.lastSeen / peer.reportedRoute without breaking heartbeat.
    const beforeFailSeen = peer.lastSeen;
    const beforeFailRoute = peer.reportedRoute;
    now += 61_000;
    shouldThrow = true;
    expect((await post(token, { action: 'status' }, 'loopback')).status).toBe('paired');
    expect(peer.lastSeen).toBe(beforeFailSeen);
    expect(peer.reportedRoute).toBe(beforeFailRoute);
    shouldThrow = false;

    // stop() flushes dirty in-memory lastSeen / reportedRoute.
    const flushedSeen = now;
    service1.stop();
    expect(peer.lastSeen).toBe(flushedSeen);
    expect(peer.reportedRoute).toBe('loopback');

    // Fresh createCompanions instance restores lastSeen and reportedRoute from store.state.companionPeers.
    const service2 = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
    try {
      expect(service2.manage({ action: 'list' }).active[0]).toMatchObject({
        id: peer.id,
        lastSeen: flushedSeen,
        reportedRoute: 'loopback',
      });
    } finally {
      service2.stop();
    }
  } finally {
    service1.stop();
    nowSpy.mockRestore();
  }
});

function findPosixSh() {
  if (process.platform === 'win32') {
    const gitUsrSh = 'C:\\Program Files\\Git\\usr\\bin\\sh.exe';
    if (fs.existsSync(gitUsrSh)) return gitUsrSh;
    const gitSh = 'C:\\Program Files\\Git\\bin\\sh.exe';
    if (fs.existsSync(gitSh)) return gitSh;
    return null;
  }
  return '/bin/sh';
}

function toPosixPath(p) {
  if (process.platform !== 'win32') return p;
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
}

function runPosixSh(shBin, args, env = {}, cwd) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    const hasPathOverride = Object.keys(env).some((k) => k.toLowerCase() === 'path');
    if (hasPathOverride) {
      for (const k of Object.keys(childEnv)) {
        if (k.toLowerCase() === 'path') delete childEnv[k];
      }
    }
    Object.assign(childEnv, env);
    for (const key of Object.keys(childEnv)) {
      if (childEnv[key] === undefined) delete childEnv[key];
    }
    const child = spawn(shBin, args, { env: childEnv, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function createFakeBin(dir, scripts) {
  const binDir = path.join(dir, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) {
    const filePath = path.join(binDir, name);
    fs.writeFileSync(filePath, content.replace(/\r\n/g, '\n'), { mode: 0o755 });
  }
  return binDir;
}

function buildPathWithFakeBin(shBin, fakeBin) {
  const sep = process.platform === 'win32' ? ':' : path.delimiter;
  if (process.platform === 'win32') {
    return `${toPosixPath(fakeBin)}:/usr/bin:/bin`;
  }
  return `${fakeBin}${sep}${process.env.PATH || '/usr/bin:/bin'}`;
}

function extractGeneratedFile(bootstrapScript, filename) {
  const marker = `cat > "\${DIR}/${filename}" <<EOF\n`;
  const start = bootstrapScript.indexOf(marker);
  if (start < 0) return null;
  const bodyStart = start + marker.length;
  const end = bootstrapScript.indexOf('\nEOF\n', bodyStart);
  if (end < 0) return null;
  return bootstrapScript.slice(bodyStart, end + 1);
}

async function emitGeneratedFileViaSh(shBin, bootstrapScript, filename, vars) {
  const marker = `cat > "\${DIR}/${filename}" <<EOF\n`;
  const start = bootstrapScript.indexOf(marker);
  if (start < 0) throw new Error(`Missing heredoc for ${filename}`);
  const end = bootstrapScript.indexOf('\nEOF\n', start + marker.length);
  if (end < 0) throw new Error(`Unterminated heredoc for ${filename}`);
  const block = bootstrapScript.slice(start, end + '\nEOF\n'.length);
  const assignments = Object.entries(vars)
    .map(([k, v]) => `${k}='${String(v).replace(/'/g, "'\\''")}'`)
    .join('\n');
  const script = `set -eu\n${assignments}\n${block}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-emit-'));
  const tmpScript = path.join(tmpDir, 'emit.sh');
  try {
    fs.writeFileSync(tmpScript, script, 'utf8');
    const res = await runPosixSh(
      shBin,
      [toPosixPath(tmpScript)],
      process.platform === 'win32' ? { PATH: '/usr/bin:/bin' } : {},
    );
    if (res.code !== 0) {
      throw new Error(`Failed to emit ${filename} (code ${res.code}): ${res.stderr}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

it('emits LF-only bootstrap, vigil.env placeholders, vigil-doctor, root checks, and watchdog.sh without emergency_decide', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const script = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + invite },
    })).text();
    expect(script).not.toContain('\r');

    const vigilEnv = extractGeneratedFile(script, 'vigil.env');
    expect(vigilEnv).not.toBeNull();
    expect(vigilEnv).toContain("VIGIL_EMERGENCY_STATE_FILE='${DIR_QUOTED}/emergency-state.json'");
    expect(vigilEnv).toContain("# VIGIL_PROXY_FILE='${DIR_QUOTED}/proxy.url'");
    expect(vigilEnv).toContain('# VIGIL_EMERGENCY_HOOK=');

    const runSh = extractGeneratedFile(script, 'run.sh');
    const vigilCall = extractGeneratedFile(script, 'vigil-call');
    const vigilDoctor = extractGeneratedFile(script, 'vigil-doctor');
    const installService = extractGeneratedFile(script, 'install-service.sh');
    const watchdogSh = extractGeneratedFile(script, 'watchdog.sh');
    for (const [label, body] of [
      ['run.sh', runSh],
      ['vigil-call', vigilCall],
      ['vigil-doctor', vigilDoctor],
      ['install-service.sh', installService],
      ['watchdog.sh', watchdogSh],
    ]) {
      expect(body, label).not.toBeNull();
      expect(body, label).not.toContain('\r');
    }

    expect(vigilDoctor).toContain('unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN');
    expect(vigilDoctor).toContain('companion-mcp.mjs" --doctor');

    expect(installService).toContain('vigil-doctor');
    expect(installService).toContain('watchdog.sh');
    expect(installService).toContain('VIGIL_PROXY_FILE');
    expect(installService).toContain('VIGIL_EMERGENCY_HOOK');
    expect(installService).toContain('--restart');
    expect(installService).toContain('is-active --quiet vigil-companion.service');

    expect(watchdogSh).not.toContain('emergency_decide');
    expect(watchdogSh).toContain('--strict-exit');
    expect(watchdogSh).toContain('.last-inbox-probe');
    expect(watchdogSh).toContain('vm-replacement-log.md');
    expect(watchdogSh).toContain('Asia/Shanghai');
    expect(watchdogSh).toContain('/proc/stat');
    expect(watchdogSh).toContain('install-service.sh');
  } finally {
    service.stop();
  }
});

it('executes bootstrap-generated install-service.sh with calibration, proxy warnings, root safety checks, and idempotency', async () => {
  const shBin = findPosixSh();
  if (!shBin) return;

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-install-sh-'));
  const homeDir = path.join(temp, 'home with space');
  const companionDir = path.join(homeDir, '.vigil-companion');
  fs.mkdirSync(path.join(companionDir, 'profile'), { recursive: true });
  const homePosix = toPosixPath(homeDir);
  const compPosix = toPosixPath(companionDir);
  const nodePosix = toPosixPath(process.execPath);
  const stateDir = path.join(temp, 'sysstate');
  fs.mkdirSync(stateDir, { recursive: true });
  const logFile = path.join(stateDir, 'systemctl.log');
  const activeFlag = path.join(stateDir, 'active');
  const stayInactiveFlag = path.join(stateDir, 'stay-inactive');
  const unitFile = path.join(homeDir, '.config/systemd/user/vigil-companion.service');
  const statePosix = toPosixPath(stateDir);

  const fakeBin = createFakeBin(temp, {
    id: `#!/bin/sh\nif [ "\${VIGIL_TEST_UID:-1000}" = "0" ]; then echo 0; else echo 1000; fi\n`,
    stat: `#!/bin/sh
if [ "\${1:-}" = "-c" ]; then
  shift 2
  target="$1"
  if [ -n "\${VIGIL_TEST_BAD_PATH:-}" ] && [ "$target" = "$VIGIL_TEST_BAD_PATH" ]; then
    echo "\${VIGIL_TEST_BAD_STAT:-1000 666}"
    exit 0
  fi
  echo "0 700"
  exit 0
fi
exec /usr/bin/stat "$@"
`,
    systemctl: `#!/bin/sh
STATE_DIR='${statePosix}'
echo "$*" >> "$STATE_DIR/systemctl.log"
is_user=0
if [ "\${1:-}" = "--user" ]; then
  is_user=1
  shift
fi
case "\${1:-}" in
  show-environment) exit 0 ;;
  daemon-reload|enable) exit 0 ;;
  is-active)
    [ -f "$STATE_DIR/active" ] && exit 0
    exit 3
    ;;
  restart)
    if [ -f "$STATE_DIR/stay-inactive" ]; then
      rm -f "$STATE_DIR/active"
      exit 0
    fi
    : > "$STATE_DIR/active"
    exit 0
    ;;
esac
exit 0
`,
    'readlink': `#!/bin/sh
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "--" ]; then
  printf '%s\\n' "$3"
  exit 0
fi
exec /usr/bin/readlink "$@"
`,
  });

  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const rawBootstrap = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + invite },
    })).text();
    const escapedNode = nodePosix.replace(/'/g, "'\\''");
    const escapedDir = compPosix.replace(/'/g, "'\\''");
    const emitVars = {
      DIR: compPosix,
      DIR_QUOTED: escapedDir,
      DIR_EXEC: compPosix.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$'),
      NODE_BIN: nodePosix,
      NODE_QUOTED: escapedNode,
    };

    for (const f of ['package.json', 'companion-mcp.mjs', 'companion-profile.mjs', 'mcp-rpc.mjs', 'version.mjs', 'limits.js', 'run.sh', 'vigil-call']) {
      fs.writeFileSync(path.join(companionDir, f), f === 'run.sh' || f === 'vigil-call' ? '#!/bin/sh\nexit 0\n' : '// stub\n', { mode: 0o700 });
    }
    await emitGeneratedFileViaSh(shBin, rawBootstrap, 'vigil-doctor', emitVars);
    await emitGeneratedFileViaSh(shBin, rawBootstrap, 'install-service.sh', emitVars);
    await emitGeneratedFileViaSh(shBin, rawBootstrap, 'watchdog.sh', emitVars);
    for (const generated of ['vigil-doctor', 'install-service.sh', 'watchdog.sh']) {
      const generatedPath = path.join(companionDir, generated);
      fs.chmodSync(generatedPath, 0o700);
      expect(fs.readFileSync(generatedPath, 'utf8'), generated).not.toContain('\r');
      const syntaxCheck = await runPosixSh(shBin, ['-n', toPosixPath(generatedPath)]);
      expect(syntaxCheck.code, `${generated}: ${syntaxCheck.stderr}`).toBe(0);
    }

    // Verify vigil-doctor unsets inherited credentials and invokes companion-mcp.mjs --doctor.
    const doctorStubPath = path.join(companionDir, 'companion-mcp.mjs');
    const doctorProbeEnvFile = path.join(stateDir, 'doctor-probe.json');
    fs.writeFileSync(
      doctorStubPath,
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(doctorProbeEnvFile)}, JSON.stringify({ argv: process.argv.slice(2), token: process.env.VIGIL_COMPANION_TOKEN ?? null, tokenFile: process.env.VIGIL_COMPANION_TOKEN_FILE ?? null, join: process.env.VIGIL_COMPANION_JOIN ?? null }));`,
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(companionDir, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(companionDir, 'vigil.env'), `VIGIL_SERVER_URL='${url}'\n`, { mode: 0o600 });
    const doctorRes = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'vigil-doctor'))], {
      HOME: homePosix,
      PATH: process.platform === 'win32' ? '/usr/bin:/bin' : process.env.PATH,
      VIGIL_COMPANION_TOKEN: 'inherited-token',
      VIGIL_COMPANION_TOKEN_FILE: '/inherited/file',
      VIGIL_COMPANION_JOIN: 'inherited-join',
    });
    expect(doctorRes.code, doctorRes.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(doctorProbeEnvFile, 'utf8'))).toEqual({
      argv: ['--doctor'],
      token: null,
      tokenFile: null,
      join: null,
    });
    fs.writeFileSync(doctorStubPath, '// stub\n', { mode: 0o600 });

    const proxyPath = path.join(homeDir, 'proxy.url');
    const proxyPosix = toPosixPath(proxyPath);
    const hookPath = path.join(homeDir, 'hook.sh');
    const hookPosix = toPosixPath(hookPath);
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(proxyPath, 'http://secretuser:supersecretpass@proxy.internal:8080\r\nhttp://second-line:3128\r\n');

    const vigilEnvPath = path.join(companionDir, 'vigil.env');
    fs.writeFileSync(
      vigilEnvPath,
      [
        `VIGIL_SERVER_URL='${url}'`,
        `VIGIL_COMPANION_INVITE='${invite}'`,
        `VIGIL_COMPANION_NAME='Muse'`,
        `VIGIL_COMPANION_PROFILE_KEY='${'a'.repeat(43)}'`,
        `VIGIL_COMPANION_PROFILE_DIR='$HOME/.vigil-companion/profile'`,
        `VIGIL_EMERGENCY_STATE_FILE='\${HOME}/.vigil-companion/emergency-state.json'`,
        `VIGIL_PROXY_FILE='$HOME/proxy.url'`,
        `VIGIL_EMERGENCY_HOOK='\${HOME}/hook.sh'`,
        '',
      ].join('\r\n'),
      { mode: 0o600 },
    );

    const baseEnv = {
      HOME: homePosix,
      PATH: buildPathWithFakeBin(shBin, fakeBin),
      VIGIL_TEST_UID: '1000',
    };

    // 1. First install calibrates CRLF + $HOME + warns on proxy CRLF/multiline/auth without leaking secrets.
    const first = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh'))], baseEnv);
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0);
    const combined1 = first.stdout + first.stderr;
    expect(combined1).not.toContain('secretuser');
    expect(combined1).not.toContain('supersecretpass');
    expect(combined1).not.toContain('proxy.internal');
    expect(combined1).toMatch(/CRLF|换行/);
    expect(combined1).toMatch(/多行/);
    expect(combined1).toMatch(/认证|凭据/);

    const calibratedEnv = fs.readFileSync(vigilEnvPath, 'utf8');
    expect(calibratedEnv).not.toContain('\r');
    expect(calibratedEnv).not.toContain('$HOME');
    expect(calibratedEnv).not.toContain('${HOME}');
    expect(calibratedEnv).toContain(`VIGIL_COMPANION_PROFILE_DIR='${homePosix}/.vigil-companion/profile'`);
    expect(calibratedEnv).toContain(`VIGIL_EMERGENCY_STATE_FILE='${homePosix}/.vigil-companion/emergency-state.json'`);
    expect(calibratedEnv).toContain(`VIGIL_PROXY_FILE='${proxyPosix}'`);
    expect(calibratedEnv).toContain(`VIGIL_EMERGENCY_HOOK='${hookPosix}'`);
    if (process.platform !== 'win32') {
      expect(fs.statSync(vigilEnvPath).mode & 0o777).toBe(0o600);
    }
    expect(fs.existsSync(unitFile)).toBe(true);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('restart vigil-companion.service');

    // Empty proxy file warning.
    fs.writeFileSync(proxyPath, '   \n');
    const emptyProxyRun = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh'))], baseEnv);
    expect(emptyProxyRun.code).toBe(0);
    expect(emptyProxyRun.stdout + emptyProxyRun.stderr).toMatch(/空/);

    // 2. Idempotent second run skips restart when unit matches and service is active.
    fs.writeFileSync(proxyPath, 'http://clean-proxy.internal:8080\n');
    fs.writeFileSync(logFile, '');
    const second = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh'))], baseEnv);
    expect(second.code).toBe(0);
    expect(fs.readFileSync(logFile, 'utf8')).not.toContain('restart');
    expect(second.stdout + second.stderr).toContain('跳过重启');

    // 3. --restart forces restart even when unit matches and service is active.
    fs.writeFileSync(logFile, '');
    const forced = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh')), '--restart'], baseEnv);
    expect(forced.code).toBe(0);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('restart vigil-companion.service');

    // 3b. Calibration (e.g. CRLF or $HOME expansion) forces restart even when unit matches and service is active.
    fs.writeFileSync(logFile, '');
    fs.writeFileSync(
      vigilEnvPath,
      [
        `VIGIL_SERVER_URL='${url}'`,
        `VIGIL_COMPANION_INVITE='${invite}'`,
        `VIGIL_COMPANION_NAME='Muse'`,
        `VIGIL_COMPANION_PROFILE_KEY='${'a'.repeat(43)}'`,
        `VIGIL_COMPANION_PROFILE_DIR='$HOME/.vigil-companion/profile'`,
        `VIGIL_EMERGENCY_STATE_FILE='${homePosix}/.vigil-companion/emergency-state.json'`,
        `VIGIL_PROXY_FILE='${proxyPosix}' # keep inline comment`,
        `VIGIL_EMERGENCY_HOOK='${hookPosix}' # keep inline comment`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const calibratedRestart = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh'))], baseEnv);
    expect(calibratedRestart.code, calibratedRestart.stderr).toBe(0);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('restart vigil-companion.service');
    expect(fs.readFileSync(vigilEnvPath, 'utf8')).toContain(`VIGIL_COMPANION_PROFILE_DIR='${homePosix}/.vigil-companion/profile'`);

    // 3c. Trailing non-comment garbage after a closing quote fails closed.
    fs.writeFileSync(
      vigilEnvPath,
      `VIGIL_EMERGENCY_HOOK='${hookPosix}' unexpected_token\n`,
      { mode: 0o600 },
    );
    const badEnvSyntax = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh'))], baseEnv);
    expect(badEnvSyntax.code).not.toBe(0);

    // Restore valid vigil.env with inline comments for root checks.
    fs.writeFileSync(
      vigilEnvPath,
      [
        `VIGIL_SERVER_URL='${url}'`,
        `VIGIL_COMPANION_INVITE='${invite}'`,
        `VIGIL_COMPANION_NAME='Muse'`,
        `VIGIL_COMPANION_PROFILE_KEY='${'a'.repeat(43)}'`,
        `VIGIL_COMPANION_PROFILE_DIR='${homePosix}/.vigil-companion/profile'`,
        `VIGIL_EMERGENCY_STATE_FILE='${homePosix}/.vigil-companion/emergency-state.json'`,
        `VIGIL_PROXY_FILE='${proxyPosix}' # inline note`,
        `VIGIL_EMERGENCY_HOOK='${hookPosix}' # inline note`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    // 4. Fails non-zero if service remains inactive after restart.
    fs.writeFileSync(stayInactiveFlag, '1');
    const failedVerify = await runPosixSh(shBin, [toPosixPath(path.join(companionDir, 'install-service.sh')), '--restart'], baseEnv);
    expect(failedVerify.code).not.toBe(0);
    fs.rmSync(stayInactiveFlag, { force: true });

    // 5. Root safety checks refuse unsafe vigil-doctor, watchdog.sh, VIGIL_PROXY_FILE, and VIGIL_EMERGENCY_HOOK (even with inline # comments).
    for (const badTarget of [
      `${compPosix}/vigil-doctor`,
      `${compPosix}/watchdog.sh`,
      proxyPosix,
      hookPosix,
    ]) {
      const rootBad = await runPosixSh(
        shBin,
        [toPosixPath(path.join(companionDir, 'install-service.sh'))],
        { ...baseEnv, VIGIL_TEST_UID: '0', VIGIL_TEST_BAD_PATH: badTarget, VIGIL_TEST_BAD_STAT: '1000 666' },
      );
      expect(rootBad.code, badTarget).not.toBe(0);
    }

    // 5b. Root safety checks refuse a non-existent VIGIL_EMERGENCY_HOOK inside a writable/non-root parent dir (TOCTOU).
    const writableDir = path.join(temp, 'writable-parent');
    fs.mkdirSync(writableDir, { recursive: true });
    const missingHookPosix = toPosixPath(path.join(writableDir, 'future-hook.sh'));
    fs.writeFileSync(
      vigilEnvPath,
      [
        `VIGIL_SERVER_URL='${url}'`,
        `VIGIL_COMPANION_PROFILE_DIR='${homePosix}/.vigil-companion/profile'`,
        `VIGIL_EMERGENCY_HOOK='${missingHookPosix}'`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const rootMissingHookBad = await runPosixSh(
      shBin,
      [toPosixPath(path.join(companionDir, 'install-service.sh'))],
      { ...baseEnv, VIGIL_TEST_UID: '0', VIGIL_TEST_BAD_PATH: toPosixPath(writableDir), VIGIL_TEST_BAD_STAT: '1000 777' },
    );
    expect(rootMissingHookBad.code).not.toBe(0);

    // 6. watch.pid fallback skips duplicate launch when PID is alive and --restart is not passed.
    const noSystemdBin = createFakeBin(path.join(temp, 'no-systemd'), {
      id: `#!/bin/sh\necho 1000\n`,
      systemctl: `#!/bin/sh\nexit 1\n`,
      nohup: `#!/bin/sh\necho "nohup-invoked" >> '${statePosix}/nohup.log'\nsleep 30 &\necho $!\n`,
    });
    fs.writeFileSync(
      vigilEnvPath,
      `VIGIL_SERVER_URL='${url}'\nVIGIL_COMPANION_PROFILE_DIR='${homePosix}/.vigil-companion/profile'\n`,
      { mode: 0o600 },
    );
    const watchPidFile = path.join(companionDir, 'watch.pid');
    const nohupLog = path.join(stateDir, 'nohup.log');
    const fakeWatchScript = path.join(companionDir, 'watch.sh');
    fs.writeFileSync(fakeWatchScript, '#!/bin/sh\nsleep 10\n', { mode: 0o700 });
    const noSysEnv = {
      HOME: homePosix,
      PATH: buildPathWithFakeBin(shBin, noSystemdBin),
    };
    const launchRes = await runPosixSh(
      shBin,
      ['-c', `sh '${compPosix}/watch.sh' >/dev/null 2>&1 </dev/null & echo $! > '${toPosixPath(watchPidFile)}'; sh '${compPosix}/install-service.sh'; rc=$?; kill "$(cat '${toPosixPath(watchPidFile)}')" 2>/dev/null || true; exit $rc`],
      noSysEnv,
    );
    expect(launchRes.code, launchRes.stdout + launchRes.stderr).toBe(0);
    expect(launchRes.stdout + launchRes.stderr).toContain('已在运行');
    expect(fs.existsSync(nohupLog)).toBe(false);
  } finally {
    service.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, process.platform === 'win32' ? 150000 : 60000);

it('executes watchdog.sh silently when healthy, surfaces pending alerts, recovers inactive service, and throttles fallback probes', async () => {
  const shBin = findPosixSh();
  if (!shBin) return;

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-watchdog-sh-'));
  const homeDir = path.join(temp, 'home');
  const companionDir = path.join(homeDir, '.vigil-companion');
  fs.mkdirSync(companionDir, { recursive: true });
  const homePosix = toPosixPath(homeDir);
  const compPosix = toPosixPath(companionDir);
  const nodePosix = toPosixPath(process.execPath);
  const stateDir = path.join(temp, 'sysstate');
  fs.mkdirSync(stateDir, { recursive: true });
  const statePosix = toPosixPath(stateDir);
  const activeFlag = path.join(stateDir, 'active');
  const recoverFailFlag = path.join(stateDir, 'recover-fail');
  const callLog = path.join(stateDir, 'vigil-call.log');
  const callMode = path.join(stateDir, 'vigil-call.mode');
  const installLog = path.join(stateDir, 'install.log');
  const replacementLog = path.join(temp, 'vm-replacement-log.md');
  const emergencyStateFile = path.join(companionDir, 'emergency-state.json');

  const fakeBin = createFakeBin(temp, {
    id: `#!/bin/sh\necho 1000\n`,
    hostname: `#!/bin/sh\necho vigil-test-vm\n`,
    uptime: `#!/bin/sh\nif [ "\${1:-}" = "-s" ]; then echo "2026-12-25 10:00:00"; else echo "up"; fi\n`,
    systemctl: `#!/bin/sh
STATE_DIR='${statePosix}'
if [ "\${1:-}" = "--user" ]; then shift; fi
case "\${1:-}" in
  show-environment) exit 0 ;;
  is-active)
    [ -f "$STATE_DIR/active" ] && exit 0
    exit 3
    ;;
esac
exit 0
`,
  });

  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled: true, companionPort: 0 }, () => ({}), () => {});
  await service.start();
  const url = service.manage({ action: 'list' }).localUrl;
  try {
    const { prompt } = service.manage({ action: 'invite', name: 'Muse' });
    const invite = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
    const rawBootstrap = await (await fetch(url + '/api/companion/bootstrap', {
      headers: { Authorization: 'Bearer ' + invite },
    })).text();
    const escapedNode = nodePosix.replace(/'/g, "'\\''");
    await emitGeneratedFileViaSh(shBin, rawBootstrap, 'watchdog.sh', {
      DIR: compPosix,
      NODE_BIN: nodePosix,
      NODE_QUOTED: escapedNode,
    });
    fs.chmodSync(path.join(companionDir, 'watchdog.sh'), 0o700);
    const wdSyntax = await runPosixSh(shBin, ['-n', toPosixPath(path.join(companionDir, 'watchdog.sh'))]);
    expect(wdSyntax.code, wdSyntax.stderr).toBe(0);
    fs.writeFileSync(
      path.join(companionDir, 'vigil-call'),
      `#!/bin/sh
STATE_DIR='${statePosix}'
echo "$1" >> "$STATE_DIR/vigil-call.log"
MODE=$(cat "$STATE_DIR/vigil-call.mode" 2>/dev/null || echo ok-empty)
case "$MODE" in
  timeout) sleep 6; exit 124 ;;
  error) echo "network error" >&2; exit 1 ;;
  pending) echo '{"ok":true,"result":{"requestId":"EMG-PROBE","target":"youtube.com","reason":"probe reason","receivedAt":0,"ackedAt":123}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac
`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(companionDir, 'install-service.sh'),
      `#!/bin/sh
STATE_DIR='${statePosix}'
echo "install" >> "$STATE_DIR/install.log"
if [ -f "$STATE_DIR/recover-fail" ]; then
  echo "simulated install failure" >&2
  exit 1
fi
: > "$STATE_DIR/active"
exit 0
`,
      { mode: 0o700 },
    );

    const baseEnv = {
      HOME: homePosix,
      PATH: buildPathWithFakeBin(shBin, fakeBin),
      VIGIL_REPLACEMENT_LOG: toPosixPath(replacementLog),
    };
    const wdPath = toPosixPath(path.join(companionDir, 'watchdog.sh'));

    // 1. Healthy: completely silent and zero vigil-call requests.
    fs.writeFileSync(activeFlag, '1');
    fs.writeFileSync(emergencyStateFile, JSON.stringify({
      version: 1,
      streamState: 'connected',
      updatedAt: Date.now(),
      pending: null,
    }));
    const healthy = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(healthy.code).toBe(0);
    expect(healthy.stdout).toBe('');
    expect(healthy.stderr).toBe('');
    expect(fs.existsSync(callLog)).toBe(false);

    // 2. Pending alert: prints summary with required fields, never calls emergency_decide.
    fs.writeFileSync(emergencyStateFile, JSON.stringify({
      version: 1,
      streamState: 'connected',
      updatedAt: Date.now(),
      pending: {
        requestId: 'EMG-42',
        target: 'example.com',
        reason: 'urgent doc lookup',
        receivedAt: 0,
        ackedAt: 1700000001000,
      },
    }));
    const pendingRes = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(pendingRes.code).toBe(0);
    expect(pendingRes.stdout).toContain('EMG-42');
    expect(pendingRes.stdout).toContain('example.com');
    expect(pendingRes.stdout).toContain('urgent doc lookup');
    expect(pendingRes.stdout).toContain('receivedAt=0');
    expect(pendingRes.stdout).toContain('ackedAt=1700000001000');
    expect(fs.existsSync(callLog)).toBe(false);

    // 3. Stale/corrupt/missing state triggers throttled fallback emergency_inbox probe (30s cooldown) and exits 0 on timeout/failure.
    fs.writeFileSync(emergencyStateFile, JSON.stringify({
      version: 1,
      streamState: 'connected',
      updatedAt: Date.now() - 120_000,
      pending: null,
    }));
    fs.writeFileSync(callMode, 'timeout');
    const probe1 = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(probe1.code).toBe(0);
    expect(probe1.stdout).toMatch(/emergency_unknown|未知/);
    expect(fs.existsSync(path.join(companionDir, '.last-inbox-probe'))).toBe(true);
    expect(fs.readFileSync(callLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(fs.readFileSync(callLog, 'utf8')).toContain('emergency_inbox');

    // Second run immediately after is throttled (no second vigil-call).
    const probe2 = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(probe2.code).toBe(0);
    expect(fs.readFileSync(callLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // Resetting cooldown allows another probe on corrupt JSON.
    fs.writeFileSync(path.join(companionDir, '.last-inbox-probe'), '1');
    fs.writeFileSync(emergencyStateFile, '{broken');
    fs.writeFileSync(callMode, 'error');
    const probe3 = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(probe3.code).toBe(0);
    expect(probe3.stdout).toMatch(/emergency_unknown|未知/);
    expect(fs.readFileSync(callLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // 3b. Empty pending {} is NOT treated as an alert and falls through to probe; backward clock jump does not permanently suppress probe.
    fs.writeFileSync(path.join(companionDir, '.last-inbox-probe'), String(Date.now() + 3600_000));
    fs.writeFileSync(emergencyStateFile, JSON.stringify({
      version: 1,
      streamState: 'connected',
      updatedAt: Date.now(),
      pending: {},
    }));
    fs.writeFileSync(callMode, 'pending');
    const probePending = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(probePending.code).toBe(0);
    expect(probePending.stdout).toContain('status=emergency_pending');
    expect(probePending.stdout).toContain('EMG-PROBE');
    expect(probePending.stdout).toContain('youtube.com');
    expect(fs.readFileSync(callLog, 'utf8').trim().split('\n')).toHaveLength(3);

    // 3c. Unexpanded ${HOME} and $HOME in vigil.env VIGIL_EMERGENCY_STATE_FILE are ignored by watchdog.sh (fall back to $DIR/emergency-state.json).
    fs.writeFileSync(path.join(companionDir, '.last-inbox-probe'), '1');
    for (const unexpanded of [`'\${HOME}/ignored-state.json'`, `'$HOME/ignored-state.json'`]) {
      fs.writeFileSync(
        path.join(companionDir, 'vigil.env'),
        `VIGIL_EMERGENCY_STATE_FILE=${unexpanded}\n`,
        { mode: 0o600 },
      );
      fs.writeFileSync(emergencyStateFile, JSON.stringify({
        version: 1,
        streamState: 'connected',
        updatedAt: Date.now(),
        pending: null,
      }));
      const fallbackHealthy = await runPosixSh(shBin, [wdPath], baseEnv);
      expect(fallbackHealthy.code).toBe(0);
      expect(fallbackHealthy.stdout).toBe('');
      expect(fs.readFileSync(callLog, 'utf8').trim().split('\n')).toHaveLength(3);
    }
    fs.rmSync(path.join(companionDir, 'vigil.env'), { force: true });

    // 4. Inactive service appends replacement log (timestamp, host, boot, reason), runs install-service.sh, verifies active.
    fs.rmSync(activeFlag, { force: true });
    fs.writeFileSync(emergencyStateFile, JSON.stringify({
      version: 1,
      streamState: 'connected',
      updatedAt: Date.now(),
      pending: null,
    }));
    const recovered = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(recovered.code).toBe(0);
    expect(recovered.stdout).toContain('status=recovered');
    expect(fs.existsSync(installLog)).toBe(true);
    const logContent = fs.readFileSync(replacementLog, 'utf8');
    expect(logContent).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(logContent).toContain('vigil-test-vm');
    expect(logContent).toContain('2026-12-25 10:00:00');

    // 4b. Cooldown suppresses consecutive identical service_inactive log entries within 60s.
    fs.rmSync(activeFlag, { force: true });
    const recoveredAgain = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(recoveredAgain.code).toBe(0);
    expect(recoveredAgain.stdout).toContain('status=recovered');
    expect(fs.readFileSync(replacementLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // 4c. Oversized replacement log (>256 KiB) rotates down to last 200 lines.
    const fillerLines = Array.from({ length: 4000 }, (_, i) => `- 2026-01-01 00:00:00 +0800 | host=old | boot=old | reason=line-${i} padding-padding-padding-padding`);
    fs.writeFileSync(replacementLog, fillerLines.join('\n') + '\n');
    fs.rmSync(path.join(companionDir, '.last-replacement-log'), { force: true });
    fs.rmSync(activeFlag, { force: true });
    const rotated = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(rotated.code).toBe(0);
    const rotatedLines = fs.readFileSync(replacementLog, 'utf8').trim().split('\n');
    expect(rotatedLines.length).toBeLessThanOrEqual(200);
    expect(rotatedLines[rotatedLines.length - 1]).toContain('reason=service_inactive');

    // 5. Recovery failure exits 0 by default, non-zero ONLY with --strict-exit.
    fs.rmSync(activeFlag, { force: true });
    fs.writeFileSync(recoverFailFlag, '1');
    const failDefault = await runPosixSh(shBin, [wdPath], baseEnv);
    expect(failDefault.code).toBe(0);
    expect(failDefault.stdout).toContain('status=recovery_failed');

    const failStrict = await runPosixSh(shBin, [wdPath, '--strict-exit'], baseEnv);
    expect(failStrict.code).not.toBe(0);
    expect(failStrict.stdout).toContain('status=recovery_failed');
  } finally {
    service.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, process.platform === 'win32' ? 90000 : 30000);
