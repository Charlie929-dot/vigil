// Optional companion-only bridge. SSH provides rendezvous on a private VPS.
// End-to-end mutual TLS keeps the VPS outside the application trust boundary.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
function forward(a, b) {
  for (const socket of [a, b]) {
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { a.destroy(); b.destroy(); });
    socket.setTimeout(30000, () => socket.destroy());
  }
  a.pipe(b).pipe(a);
}

// Verify the exact socket before allowing any agent data to reach it.
function attach(socket, target, key) {
  const local = net.connect(target, host);
  const nonce = crypto.randomBytes(32).toString('base64url');
  const close = () => { local.destroy(); socket.destroy(); };
  const timer = setTimeout(close, 3000);
  socket.once('error', close);
  socket.once('close', close);
  local.once('error', close);
  local.once('close', () => { clearTimeout(timer); close(); });
  let head = '';
  function receive(chunk) {
    head += chunk.toString('latin1');
    if (head.length > 4096) return close();
    if (!head.includes('\r\n\r\n')) return;
    const signature = /\r\nx-vigil-proof: ([\w-]{86})\r\n/i.exec(head)?.[1];
    if (!head.startsWith('HTTP/1.1 204 ') || !head.endsWith('\r\n\r\n') || !signature ||
        !crypto.verify(null, Buffer.from('bridge:' + nonce), key, Buffer.from(signature, 'base64url'))) return close();
    clearTimeout(timer);
    local.off('data', receive);
    forward(socket, local);
  }
  local.on('data', receive);
  local.write('HEAD /api/companion/bridge HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Vigil-Challenge: ' + nonce + '\r\n\r\n');
}

export function bridge(role, credentials, target, publicKey) {
  const key = role === 'host' ? crypto.createPublicKey({
    key: Buffer.from(publicKey, 'base64url'), type:'spki', format:'der',
  }) : undefined;
  if (key && key.asymmetricKeyType !== 'ed25519') throw Error('Invalid VIGIL_BRIDGE_KEY');
  const pinned = new crypto.X509Certificate(credentials.ca);
  const options = { ...credentials, ca: pinned.toString(), minVersion: 'TLSv1.3', rejectUnauthorized: true };
  const server = role === 'host'
    ? tls.createServer({ ...options, requestCert: true, handshakeTimeout: 5000 }, socket => {
        if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== pinned.fingerprint256)
          return socket.destroy();
        attach(socket, target, key);
      })
    : net.createServer(socket => {
        const remote = tls.connect({ ...options, host, port: target, servername: 'vigil-host',
          checkServerIdentity(name, cert) {
            return tls.checkServerIdentity(name, cert) ||
              (cert.fingerprint256 === pinned.fingerprint256 ? undefined : Error('Unexpected relay certificate'));
          },
        });
        forward(socket, remote);
      });
  server.maxConnections = 16;
  return server;
}

function port(value) {
  if (!/^\d{1,5}$/.test(value) || +value < 1024 || +value > 65535) throw Error('Invalid port');
  return +value;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , role, alias, local, rendezvous = '47831', tunnel = '47832'] = process.argv;
  if (!['host','agent'].includes(role) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias))
    throw Error('Usage: node connect.mjs host|agent ssh-alias local-port [relay-port] [tunnel-port]');
  const owner = role === 'host';
  const credentials = {
    key: readFileSync(role + '.key'), cert: readFileSync(role + '.crt'),
    ca: readFileSync(owner ? 'agent.crt' : 'host.crt'),
  };
  const server = bridge(role, credentials, port(owner ? local : tunnel), process.env.VIGIL_BRIDGE_KEY);
  const spec = owner ? [port(rendezvous), port(tunnel)] : [port(tunnel), port(rendezvous)];
  let child, timer, stopping = false, failures = 0;
  function connect() {
    if (stopping) return;
    const start = Date.now();
    child = spawn('ssh', ['-NT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=10', owner ? '-R' : '-L', host + ':' + spec.join(':' + host + ':'), alias],
      { stdio: ['ignore','ignore','inherit'], windowsHide: true });
    child.on('error', () => console.error('SSH launch failed'));
    child.once('close', () => {
      if (stopping) return;
      if (Date.now() - start > 60000) failures = 0;
      if (++failures > 6) { console.error('SSH unavailable'); process.exit(1); }
      timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** failures));
    });
  }
  server.listen(port(owner ? tunnel : local), host, connect);
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => {
    stopping = true;
    clearTimeout(timer);
    child?.kill();
    server.close();
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
