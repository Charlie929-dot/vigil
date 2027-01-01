import net from 'node:net';
import { connectWebSocket } from './ws-lite.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  matchesNoProxy,
  openHttpConnectTunnel,
  parseProxySpec,
  upgradeTunnelToTls,
} from './proxy-tunnel.mjs';

const servers = [];

function startTcpServer(onConnection) {
  return new Promise((resolve) => {
    const server = net.createServer(onConnection);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise((r) => s.close(r));
  }
});

describe('server/proxy-tunnel', () => {
  it('parses proxy specs with optional scheme, credentials, and IPv6 hosts', () => {
    expect(parseProxySpec('127.0.0.1:8080')).toMatchObject({
      host: '127.0.0.1',
      port: 8080,
      hasAuth: false,
      auth: '',
    });
    expect(parseProxySpec('http://user:p%40ss@[::1]:3129')).toMatchObject({
      host: '::1',
      port: 3129,
      hasAuth: true,
      auth: `Basic ${Buffer.from('user:p@ss').toString('base64')}`,
    });
    expect(() => parseProxySpec('https://proxy.example:443')).toThrow(/代理地址/);
    expect(parseProxySpec('https://proxy.example', { allowHttpsScheme: true })).toMatchObject({
      host: 'proxy.example',
      port: 443,
    });
    expect(parseProxySpec('', { returnNullOnEmpty: true })).toBeNull();
  });

  it('matches NO_PROXY rules across wildcards, subdomains, ports, and schemes', () => {
    expect(matchesNoProxy('a.ts.net', '')).toBe(false);
    expect(matchesNoProxy('a.ts.net', '*')).toBe(true);
    expect(matchesNoProxy('sub.example.com', '.example.com,other.org')).toBe(true);
    expect(matchesNoProxy('example.com', '.example.com')).toBe(true);
    expect(matchesNoProxy('notexample.com', 'example.com')).toBe(false);
    expect(matchesNoProxy('api.internal', 'https://api.internal:443')).toBe(true);
  });

  it('opens an HTTP CONNECT tunnel, sends Proxy-Authorization, and unshifts trailing bytes', async () => {
    let seenRequest = '';
    const { port } = await startTcpServer((socket) => {
      socket.once('data', (chunk) => {
        seenRequest = chunk.toString('latin1');
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\nTRAILING');
      });
    });

    const proxy = parseProxySpec(`http://alice:secret@127.0.0.1:${port}`);
    const socket = await openHttpConnectTunnel(proxy, 'demo.ts.net', 443);
    try {
      expect(seenRequest).toContain('CONNECT demo.ts.net:443 HTTP/1.1');
      expect(seenRequest).toContain(`Proxy-Authorization: ${proxy.auth}`);
      const trailing = await new Promise((resolve) => {
        socket.once('data', (buf) => resolve(buf.toString('utf8')));
        socket.resume();
      });
      expect(trailing).toBe('TRAILING');
    } finally {
      socket.destroy();
    }
  });

  it('attaches proxyStatus on non-200 responses and rejects oversized proxy headers', async () => {
    const { port: authPort } = await startTcpServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      });
    });
    await expect(
      openHttpConnectTunnel({ host: '127.0.0.1', port: authPort, auth: '' }, 'demo.ts.net', 443),
    ).rejects.toMatchObject({ proxyStatus: 407 });

    const { port: bigPort } = await startTcpServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nX-Big: ' + 'a'.repeat(70000));
      });
    });
    await expect(
      openHttpConnectTunnel({ host: '127.0.0.1', port: bigPort, auth: '' }, 'demo.ts.net', 443),
    ).rejects.toThrow(/响应头过大/);
  });

  it('honors AbortSignal on tunnel open and TLS upgrade', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled-by-test'));
    await expect(
      openHttpConnectTunnel({ host: '127.0.0.1', port: 1, auth: '' }, 'demo.ts.net', 443, {
        signal: controller.signal,
      }),
    ).rejects.toThrow('cancelled-by-test');

    const dummy = new net.Socket();
    await expect(
      upgradeTunnelToTls(dummy, 'demo.ts.net', { signal: controller.signal }),
    ).rejects.toThrow('cancelled-by-test');
    expect(dummy.destroyed).toBe(true);
  });
});

it('cancels a pending WebSocket upgrade after proxy CONNECT succeeds', async () => {
  const controller = new AbortController();
  const { port } = await startTcpServer(socket => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () => controller.abort(new Error('cancel upgrade')));
    });
  });
  await expect(connectWebSocket('ws://example.org/', {
    proxy: '127.0.0.1:' + port, signal: controller.signal, timeoutMs: 1500,
  })).rejects.toThrow('cancel upgrade');
});
