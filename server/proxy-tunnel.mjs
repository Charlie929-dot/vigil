import net from 'node:net';
import tls from 'node:tls';

export function parseProxySpec(raw, options = {}) {
  const { allowHttpsScheme = false, returnNullOnEmpty = false } = options;
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    if (returnNullOnEmpty) return null;
    throw new Error('代理地址需为 host:port 或 http://host:port');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const u = new URL(withScheme);
  const validProtocol = allowHttpsScheme
    ? (u.protocol === 'http:' || u.protocol === 'https:')
    : u.protocol === 'http:';
  if (!validProtocol || !u.hostname) {
    throw new Error('代理地址需为 host:port 或 http://host:port');
  }
  const hasAuth = Boolean(u.username || u.password);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || (u.protocol === 'https:' ? 443 : 3128)),
    hasAuth,
    rawUser: u.username,
    rawPass: u.password,
    auth: hasAuth
      ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
      : '',
  };
}

export function matchesNoProxy(hostname, noProxyRaw) {
  if (!noProxyRaw) return false;
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  for (const token of String(noProxyRaw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (token === '*') return true;
    const clean = token
      .replace(/^[a-z]+:\/\//, '')
      .replace(/:\d+$/, '')
      .replace(/^\./, '')
      .replace(/^\[|\]$/g, '');
    if (clean && (host === clean || host.endsWith(`.${clean}`))) return true;
  }
  return false;
}

export function openHttpConnectTunnel(proxy, targetHost, targetPort, options = {}) {
  const {
    signal,
    timeoutMs = 0,
    maxHeaderBytes = 65536,
    targetHostHeader,
    pauseOnSuccess = true,
  } = options;
  const hostHeader =
    targetHostHeader ||
    (String(targetHost).includes(':') && !String(targetHost).startsWith('[')
      ? `[${targetHost}]`
      : String(targetHost));

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason || new Error('请求已取消'));
    }
    let settled = false;
    let header = Buffer.alloc(0);
    let timer = null;
    const socket = net.connect({ host: proxy.host, port: proxy.port });

    const onAbort = () => finish(signal.reason || new Error('请求已取消'));
    const onError = (err) => finish(err);
    const onClose = () => finish(new Error('HTTP 代理在建立隧道前断开连接'));
    const onConnect = () => {
      const lines = [
        `CONNECT ${hostHeader}:${targetPort} HTTP/1.1`,
        `Host: ${hostHeader}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (proxy.auth) lines.push(`Proxy-Authorization: ${proxy.auth}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    };
    const onData = (chunk) => {
      header = header.length ? Buffer.concat([header, chunk]) : Buffer.from(chunk);
      if (header.length > maxHeaderBytes) {
        return finish(new Error('HTTP 代理响应头过大'));
      }
      const idx = header.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = header.subarray(0, idx).toString('latin1');
      const rest = header.subarray(idx + 4);
      const status = head.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/i.test(status)) {
        const error = new Error(`HTTP 代理拒绝隧道 (${status.slice(0, 80)})`);
        const code = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(status)?.[1];
        if (code) error.proxyStatus = Number(code);
        return finish(error);
      }
      socket.removeListener('data', onData);
      if (pauseOnSuccess) socket.pause();
      if (rest.length) socket.unshift(rest);
      finish(null, socket);
    };

    function cleanup() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('data', onData);
      socket.removeListener('connect', onConnect);
    }

    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(value);
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(new Error(`Proxy connect timeout (${proxy.host}:${proxy.port})`));
      }, timeoutMs);
      timer.unref?.();
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.on('data', onData);
  });
}

export function upgradeTunnelToTls(rawSocket, targetHost, options = {}) {
  const { signal, timeoutMs = 0, rejectUnauthorized = true } = options;
  const host = String(targetHost || '').replace(/^\[|\]$/g, '');

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      rawSocket.destroy();
      return reject(signal.reason || new Error('请求已取消'));
    }
    let settled = false;
    let timer = null;
    const tlsOpts = {
      socket: rawSocket,
      rejectUnauthorized,
    };
    if (host && !net.isIP(host)) {
      tlsOpts.servername = host;
    }
    const socket = tls.connect(tlsOpts);
    const onAbort = () => finish(signal.reason || new Error('请求已取消'));
    const onError = (err) => finish(err);
    const onSecureConnect = () => finish(null, socket);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener('secureConnect', onSecureConnect);
      if (err) {
        socket.destroy();
        rawSocket.destroy();
        reject(err);
      } else {
        resolve(value);
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => finish(new Error('TLS handshake timeout')), timeoutMs);
      timer.unref?.();
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', onSecureConnect);
    socket.once('error', onError);
    rawSocket.resume();
  });
}
