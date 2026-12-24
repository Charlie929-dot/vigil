import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';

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
