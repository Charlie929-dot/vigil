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
        expectedAppGroupId: 'study', expectedDomains: ['mooc.example'],
      };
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
    expect(script).toContain("VIGIL_COMPANION_PROFILE_DIR='${DIR}/profile'");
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
