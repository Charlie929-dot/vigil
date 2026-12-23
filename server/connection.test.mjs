import { it, expect } from 'vitest';
import { createCompanions } from './companion.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import crypto from 'node:crypto';

it('gates reverse pairing, limits pending requests, and invalidates route probes on revocation', async () => {
  const store = { state: {}, save() {}, clearDisciplinePeer() {} };
  const service = createCompanions(store, { companionEnabled:true, companionPort:0 }, () => ({}), () => {});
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
    const child = spawn(process.execPath,['server/companion-mcp.mjs'], {
      env:{ VIGIL_SERVER_URL:'http://127.0.0.1:1', VIGIL_COMPANION_ROUTES:url, VIGIL_COMPANION_TOKEN:token },
    });
    try {
      const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
      async function call() {
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
          params:{name:'vigil_request',arguments:{action:'pair'}}})+'\n');
        return JSON.parse((await lines.next()).value).result;
      }
      expect(JSON.parse((await call()).content[0].text).route).toBe(url);
      manage('revoke',id);
      expect((await call()).isError).toBe(true);
    } finally { child.stdin.end(); child.kill(); }
    expect((await post('probe',hint,nonce)).ok).toBe(false);
  } finally { service.stop(); }
});
