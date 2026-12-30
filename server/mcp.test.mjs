import { DEFAULT_BRIDGE_PORT, DEFAULT_SERVER_PORT, DEFAULT_BROWSER_BRIDGE_PORT } from './limits.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVigilServer } from './index.mjs';
import { handleJsonRpcLine, PA_OPERATING_INSTRUCTIONS, resolveBridgeUrl, TOOLS } from './mcp.mjs';

it('uses the configured Bridge URL before the loopback port and rejects invalid ports', () => {
  expect(resolveBridgeUrl({})).toBe(`http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`);
  expect(resolveBridgeUrl({ VIGIL_BRIDGE_PORT: '49876' })).toBe('http://127.0.0.1:49876');
  expect(resolveBridgeUrl({ VIGIL_BRIDGE_URL: 'http://localhost:49999/', VIGIL_BRIDGE_PORT: '49876' })).toBe('http://localhost:49999');
  for (const port of ['0', '65536', '1234.5', '1234/path']) {
    expect(() => resolveBridgeUrl({ VIGIL_BRIDGE_PORT: port })).toThrow('VIGIL_BRIDGE_PORT');
  }
  expect(PA_OPERATING_INSTRUCTIONS).toContain(`127.0.0.1:${DEFAULT_BRIDGE_PORT}/status`);
  expect(PA_OPERATING_INSTRUCTIONS).toContain('VIGIL_BRIDGE_URL');
  expect(PA_OPERATING_INSTRUCTIONS).toContain('VIGIL_BRIDGE_PORT');
});

it('keeps the independent browser extension and Docker defaults aligned with desktop ports', () => {
  const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const origin = `http://127.0.0.1:${DEFAULT_BROWSER_BRIDGE_PORT}`;
  for (const script of ['background', 'popup', 'blocked']) {
    expect(read(`../extension/${script}.js`)).toContain(`const BRIDGE_BASE = '${origin}'`);
  }
  expect(read('../extension/manifest.json')).toContain(`${origin}/*`);
  const docker = read('./Dockerfile');
  expect(docker).toContain(`ENV VIGIL_PORT=${DEFAULT_SERVER_PORT}`);
  expect(docker).toContain(`EXPOSE ${DEFAULT_SERVER_PORT}`);
  expect(docker).toContain(`process.env.VIGIL_PORT || ${DEFAULT_SERVER_PORT}`);
});

const MCP_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');

function createStdioClient(env) {
  const child = spawn(process.execPath, [MCP_SCRIPT_PATH], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = [];
  const lines = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (pending.length > 0) {
        pending.shift().resolve(parsed);
      } else {
        lines.push(parsed);
      }
    }
  });

  function nextResponse(timeoutMs = 5000) {
    if (lines.length > 0) return Promise.resolve(lines.shift());
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const timer = setTimeout(() => {
        const idx = pending.indexOf(entry);
        if (idx >= 0) pending.splice(idx, 1);
        reject(new Error('Timed out waiting for MCP stdout response'));
      }, timeoutMs);
      entry.resolve = (val) => {
        clearTimeout(timer);
        resolve(val);
      };
      pending.push(entry);
    });
  }

  function sendRaw(rawLine) {
    child.stdin.write(`${rawLine}\n`);
  }

  function sendJson(obj) {
    sendRaw(JSON.stringify(obj));
  }

  async function close() {
    if (!child.killed) {
      child.stdin.end();
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
  }

  return { child, sendRaw, sendJson, nextResponse, close };
}

describe('VIGIL MCP Server (JSON-RPC 2.0 compliance, 29 tools, isError, external PA signer)', () => {
  let tmpDir;
  let paKeysDir;
  let srv;
  let baseUrl;
  let adminToken;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mcp-srv-'));
    paKeysDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mcp-pakeys-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = started.adminToken;

    // Seed a group for vigil_update_group tests
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'games',
            label: '游戏娱乐',
            apps: ['steam'],
            start: '19:00',
            end: '22:00',
            minutes: 30,
            usedMinutes: 0,
            color: '#C85A32',
          },
        ],
      }),
    });
  });

  afterAll(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(paKeysDir, { recursive: true, force: true });
  });

  it('exposes exactly 29 MCP tools and handles JSON-RPC parse errors, ping, initialize, and isError', async () => {
    expect(TOOLS).toHaveLength(29);
    expect(TOOLS.some(t => t.name === 'vigil_discipline_heartbeat')).toBe(true);

    const parseErr = await handleJsonRpcLine('{broken-json');
    expect(parseErr).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });

    const invalidReq = await handleJsonRpcLine('[]');
    expect(invalidReq).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });

    const pingRes = await handleJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    expect(pingRes).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    const initRes = await handleJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }));
    expect(initRes.result.serverInfo.name).toBe('vigil-digital-parent-mcp');
    expect(initRes.result.protocolVersion).toBe('2024-11-05');
    expect(initRes.result.capabilities.logging).toEqual({});
    const levelRes = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'logging/setLevel', params: { level: 'warning' } }),
    );
    expect(levelRes).toEqual({ jsonrpc: '2.0', id: 6, result: {} });

    const notifRes = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    );
    expect(notifRes).toBeNull();

    const listRes = await handleJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }));
    expect(listRes.result.tools).toHaveLength(29);
    expect(listRes.result.tools.some((t) => t.name === 'vigil_approve_quit')).toBe(true);
    const manageAppTool = listRes.result.tools.find((t) => t.name === 'vigil_manage_app');
    expect(manageAppTool.inputSchema.properties.action.enum).toEqual([
      'allow',
      'block',
      'block_app',
      'unblock_app',
      'remove',
    ]);
    const grantTool = listRes.result.tools.find((t) => t.name === 'vigil_grant');
    expect(grantTool.inputSchema.properties.bypassCurfew.type).toBe('boolean');
    const lockNowTool = listRes.result.tools.find((t) => t.name === 'vigil_lock_now');
    expect(lockNowTool.description).toContain('block_app');

    const unknownMethod = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list' }),
    );
    expect(unknownMethod.error.code).toBe(-32601);

    const missingToolName = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} }),
    );
    expect(missingToolName.error.code).toBe(-32602);

    const toolErrRes = await handleJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'boom', arguments: {} } }),
      async () => {
        throw new Error('simulated tool failure');
      },
    );
    expect(toolErrRes.error).toBeUndefined();
    expect(toolErrRes.result.isError).toBe(true);
    expect(toolErrRes.result.content[0].text).toContain('simulated tool failure');
  });

  it('works end-to-end over stdio: parse error, ping, tools/list, enroll external PA, update group, and domain sanitization', async () => {
    const client = createStdioClient({
      VIGIL_SERVER_URL: baseUrl,
      VIGIL_ADMIN_TOKEN: adminToken,
      VIGIL_PA_KEYS_DIR: paKeysDir,
      VIGIL_BRIDGE_URL: 'http://127.0.0.1:1', // force HTTP admin fallback cleanly
    });

    try {
      // The stdio adapter sends an authenticated contact heartbeat on startup.
      await expect.poll(() => srv.store.state.disciplineToken, { timeout: 5000 }).toMatch(/^discipline1:/);

      // 1) Malformed JSON -> -32700
      client.sendRaw('{not valid json');
      const rParse = await client.nextResponse();
      expect(rParse.error.code).toBe(-32700);

      // 2) ping -> {}
      client.sendJson({ jsonrpc: '2.0', id: 10, method: 'ping' });
      const rPing = await client.nextResponse();
      expect(rPing).toEqual({ jsonrpc: '2.0', id: 10, result: {} });

      // 3) initialize + tools/list -> 29 tools
      client.sendJson({ jsonrpc: '2.0', id: 11, method: 'initialize' });
      const rInit = await client.nextResponse();
      expect(rInit.result.serverInfo.version).toBe('2.13.0');

      client.sendJson({ jsonrpc: '2.0', id: 12, method: 'tools/list' });
      const rList = await client.nextResponse();
      expect(rList.result.tools).toHaveLength(29);

      // 4) Unknown tool returns MCP isError: true
      client.sendJson({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'vigil_nonexistent_tool', arguments: {} },
      });
      const rErr = await client.nextResponse();
      expect(rErr.result.isError).toBe(true);
      expect(rErr.result.content[0].text).toContain('Unknown tool');

      // 5) vigil_get_status succeeds
      client.sendJson({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'vigil_get_status', arguments: {} },
      });
      const rStatus = await client.nextResponse();
      expect(rStatus.result.isError).toBeUndefined();
      const statusPayload = JSON.parse(rStatus.result.content[0].text);
      expect(statusPayload.ok).toBe(true);
      expect(statusPayload.snapshot.authorityMode).toBe('server');

      // 6) vigil_authority_enroll creates keys in VIGIL_PA_KEYS_DIR & switches to external_pa
      client.sendJson({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'vigil_authority_enroll', arguments: { agentName: 'McpTestPA' } },
      });
      const rEnroll = await client.nextResponse();
      expect(rEnroll.result.isError).toBeUndefined();
      const enrollPayload = JSON.parse(rEnroll.result.content[0].text);
      expect(enrollPayload.ok).toBe(true);
      expect(enrollPayload.snapshot.authorityMode).toBe('external_pa');

      // 7) Subsequent vigil_update_group & vigil_lock_or_allow_domain sign with the enrolled PA key
      client.sendJson({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'vigil_update_group',
          arguments: { groupId: 'games', minutes: 45, start: '18:00', end: '21:00' },
        },
      });
      const rGroup = await client.nextResponse();
      expect(rGroup.result.isError).toBeUndefined();
      const groupPayload = JSON.parse(rGroup.result.content[0].text);
      expect(groupPayload.ok).toBe(true);
      expect(groupPayload.snapshot.policy.appGroups.find((g) => g.id === 'games').minutes).toBe(45);

      client.sendJson({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'vigil_lock_or_allow_domain',
          arguments: { action: 'block', domain: 'https://www.Bilibili.com/video/123' },
        },
      });
      const rDom = await client.nextResponse();
      expect(rDom.result.isError).toBeUndefined();
      const domPayload = JSON.parse(rDom.result.content[0].text);
      expect(domPayload.ok).toBe(true);
      expect(domPayload.snapshot.policy.blockedDomains).toContain('bilibili.com');

      // 8) vigil_grant supports spaced/parenthesized app names ("t3 code (beta)") + bypassCurfew
      client.sendJson({
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: {
          name: 'vigil_grant',
          arguments: { apps: ['T3 Code (Beta).exe'], minutes: 60, bypassCurfew: true },
        },
      });
      const rGrant = await client.nextResponse();
      expect(rGrant.result.isError).toBeUndefined();
      const grantPayload = JSON.parse(rGrant.result.content[0].text);
      expect(grantPayload.ok).toBe(true);
      const appResult = grantPayload.results.find((r) => r.kind === 'temp_app');
      expect(appResult.grant.targets).toEqual(['t3 code (beta)']);
      expect(appResult.grant.bypassCurfew).toBe(true);
      expect(appResult.grant.token.split(':')).toHaveLength(7);
      expect(appResult.grant.token.split(':')[5]).toBe('curfew');

      // 9) vigil_manage_app(block_app) locks firefox without revoking active t3 code (beta) tempGrant
      client.sendJson({
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: {
          name: 'vigil_manage_app',
          arguments: { action: 'block_app', processName: 'firefox.exe' },
        },
      });
      const rBlockFf = await client.nextResponse();
      expect(rBlockFf.result.isError).toBeUndefined();
      const blockFfPayload = JSON.parse(rBlockFf.result.content[0].text);
      expect(blockFfPayload.ok).toBe(true);
      expect(blockFfPayload.snapshot.policy.blockedApps).toContain('firefox');
      expect(blockFfPayload.snapshot.tempGrants.some((g) => g.targets.includes('t3 code (beta)'))).toBe(true);

      // 10) vigil_manage_app(unblock_app) unlocks firefox cleanly
      client.sendJson({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'vigil_manage_app',
          arguments: { action: 'unblock_app', processName: 'firefox' },
        },
      });
      const rUnblockFf = await client.nextResponse();
      expect(rUnblockFf.result.isError).toBeUndefined();
      const unblockFfPayload = JSON.parse(rUnblockFf.result.content[0].text);
      expect(unblockFfPayload.ok).toBe(true);
      expect(unblockFfPayload.snapshot.policy.blockedApps).not.toContain('firefox');

      // 11) vigil_manage_app(block) on a browser routes it to blockedApps instead of appGroups
      client.sendJson({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'vigil_manage_app',
          arguments: { action: 'block', processName: 'chrome' },
        },
      });
      const rBlockChrome = await client.nextResponse();
      expect(rBlockChrome.result.isError).toBeUndefined();
      const blockChromePayload = JSON.parse(rBlockChrome.result.content[0].text);
      expect(blockChromePayload.snapshot.policy.blockedApps).toContain('chrome');
      expect(blockChromePayload.snapshot.policy.appGroups.some((g) => g.apps.includes('chrome'))).toBe(false);
    } finally {
      await client.close();
    }
  });
});
