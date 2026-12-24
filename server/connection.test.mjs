import { it, expect } from 'vitest';
import { createCompanions } from './companion.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import crypto from 'node:crypto';
import http from 'node:http';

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
      for (let i = 0; i < 100 && manage('list').active[0].lastSeen <= firstBeat; i++) {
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
});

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
