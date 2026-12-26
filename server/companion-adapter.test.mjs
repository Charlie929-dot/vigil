import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';
import { discover } from './assistant-discovery.mjs';

async function startFakeServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(entry);
      handler(entry, res, requests);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-adapter-'));
}

function runNode(args, env, input) {
  const child = spawn(process.execPath, ['server/companion-mcp.mjs', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
  if (input !== undefined) child.stdin.end(input);
  return { child, closed };
}

async function waitFor(check, timeoutMs = 5000, intervalMs = 25) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition not met in ${timeoutMs}ms`);
}

it('intersects authenticated tools, forwards a nested patch, and rejects stale tools after downgrade', async () => {
  const home = tempHome();
  let scope = 'all';
  const fake = await startFakeServer((entry,res) => {
    if (entry.body?.action === 'status') return json(res,200,{ok:true,status:'paired'});
    if (entry.body?.action === 'discover') {
      const result = discover({paired:true,desktop:true,scope,attachments:true});
      result.tools.push({name:'vigil_authority_enroll'});
      return json(res,200,{ok:true,result});
    }
    if (['vigil_update_goal','vigil_attachment_write'].includes(entry.body?.action)) return json(res,200,{ok:true,result:{status:'accepted'}});
    json(res,404,{ok:false});
  });
  const {child,closed} = runNode([],{
    HOME:home,USERPROFILE:home,VIGIL_SERVER_URL:fake.base,VIGIL_COMPANION_TOKEN:crypto.randomBytes(32).toString('base64url'),
  });
  try {
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method,params) {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
      return JSON.parse((await lines.next()).value).result;
    }
    const names = (await rpc('tools/list')).tools.map(tool=>tool.name);
    expect(names).toContain('vigil_update_goal');
    expect(names).not.toContain('vigil_authority_enroll');
    const args = {id:'plan1',goalId:'g',baseRevision:2,patch:{note:null,expectedDomains:['example.org']}};
    const call = () => rpc('tools/call',{name:'vigil_update_goal',arguments:args});
    expect((await call()).isError).toBeUndefined();
    const chunk = {id:'part1',goalId:'g',offset:0,name:'notes',data:Buffer.alloc(32768).toString('base64')};
    const upload = () => rpc('tools/call',{name:'vigil_attachment_write',arguments:chunk});
    expect((await upload()).isError).toBeUndefined();
    scope = 'own';
    expect((await upload()).isError).toBe(true);
    expect(fake.requests.filter(r=>r.body?.action==='vigil_attachment_write').map(r=>r.body))
      .toEqual([{action:'vigil_attachment_write',...chunk}]);
    expect((await call()).isError).toBe(true);
    expect(fake.requests.filter(r=>r.body?.action==='vigil_update_goal').map(r=>r.body))
      .toEqual([{action:'vigil_update_goal',...args}]);
  } finally {
    child.kill();
    await closed;
    await fake.close();
    fs.rmSync(home,{recursive:true,force:true});
  }
});

it('acknowledges only requested modern tool subscriptions, routes changes by id and honors cancellation', async () => {
  const home = tempHome();
  let scope = 'all';
  const fake = await startFakeServer((entry,res) => {
    if (entry.body?.action === 'status') return json(res,200,{ok:true,status:'paired'});
    if (entry.body?.action === 'discover') return json(res,200,{ok:true,result:discover({paired:true,desktop:true,scope})});
    json(res,404,{ok:false});
  });
  const {child,closed} = runNode([],{
    HOME:home,USERPROFILE:home,VIGIL_SERVER_URL:fake.base,VIGIL_COMPANION_TOKEN:crypto.randomBytes(32).toString('base64url'),
  });
  try {
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    const _meta = {'io.modelcontextprotocol/protocolVersion':'2026-07-28',
      'io.modelcontextprotocol/clientInfo':{name:'test',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}};
    const send = (id,method,params={}) =>
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params:{_meta,...params}})+'\n');
    send(1,'server/discover');
    expect((await read()).result.capabilities.tools.listChanged).toBe(true);
    send(2,'subscriptions/listen',{notifications:{promptsListChanged:true}});
    expect((await read()).error.code).toBe(-32602);
    const subscribe = id => send(id,'subscriptions/listen',{notifications:{toolsListChanged:true}});
    for (const id of [3,'four']) {
      subscribe(id);
      expect(await read()).toMatchObject({method:'notifications/subscriptions/acknowledged',
        params:{_meta:{'io.modelcontextprotocol/subscriptionId':id},notifications:{toolsListChanged:true}}});
    }
    subscribe(3);
    expect((await read()).error.code).toBe(-32000);
    send(undefined,'notifications/cancelled',{requestId:3});
    scope = 'own';
    send(5,'tools/list');
    expect(await read()).toMatchObject({method:'notifications/tools/list_changed',
      params:{_meta:{'io.modelcontextprotocol/subscriptionId':'four'}}});
    expect((await read()).id).toBe(5);
    send(undefined,'notifications/cancelled',{requestId:'four'});
    scope = 'all';
    send(6,'tools/list');
    expect((await read()).id).toBe(6);
  } finally {
    child.kill();
    await closed;
    await fake.close();
    fs.rmSync(home,{recursive:true,force:true});
  }
});

it('surfaces the server error detail to the --call CLI for rejected add_goal items', async () => {
  const home = tempHome();
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion') {
      json(res, 400, { ok: false, error: '请提供唯一请求编号' });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  try {
    const token = crypto.randomBytes(32).toString('base64url');
    const result = await runNode(
      ['--call', JSON.stringify({ action: 'add_goal', id: 'plan1', items: ['阅读'] })],
      { HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base, VIGIL_COMPANION_TOKEN: token },
    ).closed;
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout.trim())).toEqual({ ok: false, error: '请提供唯一请求编号' });
    expect(result.stderr).toBe('');
  } finally {
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('returns the server error detail as an MCP tool error over stdio', async () => {
  const home = tempHome();
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      json(res, 200, { ok: true, status: 'paired' });
      return;
    }
    if (entry.url === '/api/companion') {
      json(res, 400, { ok: false, error: '请提供唯一请求编号' });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  try {
    const token = crypto.randomBytes(32).toString('base64url');
    const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base, VIGIL_COMPANION_TOKEN: token },
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'vigil_request', arguments: { action: 'add_goal', id: 'plan1', items: ['阅读'] } },
      }) + '\n');
      child.stdin.end();
      const { value } = await lines.next();
      const reply = JSON.parse(value);
      expect(reply.id).toBe(1);
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toContain('请提供唯一请求编号');
    } finally {
      child.kill();
    }
  } finally {
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('logs the concrete heartbeat failure reason and logs recovery', async () => {
  const home = tempHome();
  let fail = true;
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      if (fail) json(res, 500, { ok: false, error: '维护中' });
      else json(res, 200, { ok: true, status: 'paired' });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  let child;
  try {
    const token = crypto.randomBytes(32).toString('base64url');
    const proc = runNode(['--heartbeat'], {
      HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base, VIGIL_COMPANION_TOKEN: token,
    });
    child = proc.child;
    let stderr = '';
    proc.child.stderr.on('data', chunk => { stderr += chunk; });
    await waitFor(() => stderr.includes('维护中'), 4000);
    expect(stderr).toContain('联系心跳暂时失败');
    expect(stderr).not.toContain(token);
    fail = false;
    await waitFor(() => stderr.includes('联系心跳已恢复'), 5000);
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(resolve, 1000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it('starts the presence heartbeat when the event watcher adopts a recovery key', async () => {
  const home = tempHome();
  const profileKey = crypto.randomBytes(32).toString('base64url');
  let statusRequests = 0;
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      statusRequests += 1;
      if (statusRequests === 1) json(res, 500, { ok: false, error: '暂时不可用' });
      else json(res, 200, { ok: true, status: 'paired', name: 'Muse' });
      return;
    }
    if (entry.url === '/api/companion/events') {
      json(res, 403, { ok: false, error: '未授权应急审批' });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  const proc = runNode([], {
    HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base,
    VIGIL_COMPANION_PROFILE_KEY: profileKey, VIGIL_COMPANION_NAME: 'Muse',
    VIGIL_COMPANION_PROFILE_DIR: path.join(home, 'profile'),
    VIGIL_COMPANION_TOKEN: '', VIGIL_COMPANION_TOKEN_FILE: '', VIGIL_COMPANION_JOIN: '',
  });
  try {
    await waitFor(() => statusRequests >= 1, 3000);
    proc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await waitFor(() => statusRequests >= 3, 2500);
  } finally {
    proc.child.stdin.end();
    proc.child.kill();
    await Promise.race([proc.closed, new Promise(resolve => setTimeout(resolve, 1000))]);
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it('aborts an in-flight recovery request when the stdio host closes', async () => {
  const home = tempHome();
  const profileKey = crypto.randomBytes(32).toString('base64url');
  let statusRequests = 0;
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      statusRequests += 1;
      if (statusRequests === 1) json(res, 500, { ok: false, error: '暂时不可用' });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  const proc = runNode([], {
    HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base,
    VIGIL_COMPANION_PROFILE_KEY: profileKey, VIGIL_COMPANION_NAME: 'Muse',
    VIGIL_COMPANION_PROFILE_DIR: path.join(home, 'profile'),
    VIGIL_COMPANION_TOKEN: '', VIGIL_COMPANION_TOKEN_FILE: '', VIGIL_COMPANION_JOIN: '',
  });
  try {
    await waitFor(() => statusRequests >= 1, 3000);
    proc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await waitFor(() => statusRequests >= 2, 3000);
    const startedAt = Date.now();
    proc.child.stdin.end();
    const exited = await Promise.race([
      proc.closed.then(result => ({ result })),
      new Promise(resolve => setTimeout(() => resolve(null), 1500)),
    ]);
    if (!exited) proc.child.kill();
    expect(exited).not.toBeNull();
    expect(exited.result.code).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  } finally {
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill();
    await Promise.race([proc.closed, new Promise(resolve => setTimeout(resolve, 1000))]);
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it('bounds SSE frames and notifies again when a requestId is reused with a new startedAt', async () => {
  const home = tempHome();
  const token = crypto.randomBytes(32).toString('base64url');
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      json(res, 200, { ok: true, status: 'paired' });
      return;
    }
    if (entry.url === '/api/companion/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(': connected\n\n');
      const emit = data => res.write(`event: emergency\ndata: ${JSON.stringify(data)}\n\n`);
      emit({ requestId: 'EMG-REUSE', target: 'steam.exe', reason: '第一次', startedAt: 1000, waitEndsAt: 0, receivedAt: 0 });
      emit({ requestId: 'EMG-REUSE', target: 'steam.exe', reason: '重复', startedAt: 1000, waitEndsAt: 0, receivedAt: 0 });
      res.write(`event: emergency\ndata: ${JSON.stringify({
        requestId: 'EMG-BIG', target: 'steam.exe', reason: 'x'.repeat(70000), startedAt: 1500, waitEndsAt: 0, receivedAt: 0,
      })}\n\n`);
      emit({ requestId: 'EMG-REUSE', target: 'steam.exe', reason: '再次', startedAt: 2000, waitEndsAt: 0, receivedAt: 0 });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env, HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base,
      VIGIL_COMPANION_TOKEN: token,
    },
  });
  const notifications = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.method === 'notifications/message' && message.params?.data?.kind === 'emergency_request') {
        notifications.push(message.params.data);
      }
    } catch { /* ignore non-JSON output */ }
  });
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await waitFor(() => notifications.length >= 2, 3000);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(notifications.map(item => item.startedAt)).toEqual([1000, 2000]);
    expect(notifications.map(item => item.reason)).toEqual(['第一次', '再次']);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 1000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
    });
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it('logs a rotated token file read failure with its reason', async () => {
  const home = tempHome();
  const tokenFile = path.join(home, 'token');
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  let firstRequest = true;
  const fake = await startFakeServer((entry, res) => {
    if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
      json(res, 200, { ok: true, status: 'paired' });
      if (firstRequest) {
        firstRequest = false;
        fs.rmSync(tokenFile, { force: true });
      }
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });
  let child;
  try {
    const proc = runNode(['--heartbeat'], {
      HOME: home, USERPROFILE: home, VIGIL_SERVER_URL: fake.base, VIGIL_COMPANION_TOKEN_FILE: tokenFile,
    });
    child = proc.child;
    let stderr = '';
    proc.child.stderr.on('data', chunk => { stderr += chunk; });
    await waitFor(() => stderr.includes('联系心跳暂时失败') && /ENOENT|凭证文件/.test(stderr), 8000);
    expect(stderr).not.toContain(token);
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(resolve, 1000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15000);
