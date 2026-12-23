import { bridge } from './connect.mjs';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';

function read(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 65536) throw Error('无效的中继文件');
  return readFileSync(file);
}

export function loadRelay(home = homedir()) {
  const dir = join(home, '.ssh', 'vigil-connect');
  const file = name => join(dir, name);
  const credentials = { cert: read(file('host.crt')), ca: read(file('agent.crt')), key: read(file('host.key')) };
  const host = new X509Certificate(credentials.cert);
  const peer = new X509Certificate(credentials.ca);
  const expiry = Math.min(Date.parse(host.validTo), Date.parse(peer.validTo));
  if (!host.checkPrivateKey(createPrivateKey(credentials.key)) || !host.checkHost('vigil-host') ||
      host.fingerprint256 === peer.fingerprint256 || !Number.isFinite(expiry) ||
      [host, peer].some(c => Date.parse(c.validFrom) > Date.now() || !c.verify(c.publicKey)))
    throw Error('证书身份或私钥不匹配');
  // Only read the destination. Never execute ProxyCommand, Match exec or other user SSH directives.
  const config = read(join(home, '.ssh', 'config')).toString();
  const block = config.split(/^[ \t]*Host[ \t]+vigil-relay-host[ \t]*\r?$/im)[1]?.split(/^[ \t]*(Host|Match)\s/im)[0];
  const address = block?.match(/^[ \t]*HostName[ \t]+([a-z0-9][a-z0-9.-]{0,252})[ \t]*\r?$/im)?.[1];
  if (!address || !read(file('known_hosts')).length || !read(file('host.ssh')).length)
    throw Error('请配置主机地址、SSH 密钥和固定主机公钥');
  return { credentials, file, info: { address, expiry, fingerprint: peer.fingerprint256,
    hostFingerprint: host.fingerprint256, expired: expiry <= Date.now() } };
}

function ssh(config, port) {
  const exe = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
  return spawn(exe, ['-F','none','-NTv','-o','BatchMode=yes','-o','IdentitiesOnly=yes',
    '-o','IdentityAgent=none','-o','StrictHostKeyChecking=yes','-o','HostKeyAlias=vigil-relay-pin',
    '-o','GlobalKnownHostsFile=none','-o','UserKnownHostsFile="' + config.file('known_hosts').replaceAll('\\','/') + '"',
    '-i',config.file('host.ssh'),'-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=10',
    '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
    '-R','127.0.0.1:47831:127.0.0.1:' + port, 'vigilhost@' + config.info.address],
    { windowsHide:true, stdio:['ignore','ignore','pipe'] });
}

export function desktopRelay(load = loadRelay, launch = ssh) {
  let run, error = '';
  function stop(message = '') {
    const old = run;
    run = undefined;
    error = message;
    if (!old) return;
    clearTimeout(old.retry);
    clearTimeout(old.handshake);
    clearInterval(old.expiration);
    old.child?.kill();
    old.server.close();
    for (const socket of old.sockets) socket.destroy();
  }
  function status() {
    if (run) return { ...run.info, phase:run.phase, attempts:run.failures };
    try {
      const {info} = load();
      return { ...info, phase:'off', error:info.expired ? '中继证书已过期，请更换证书' : error };
    } catch {
      return { phase:'missing', error:'请检查 ~/.ssh/vigil-connect 内的证书、私钥、固定公钥及 SSH 主机配置' };
    }
  }
  function start(localUrl, key) {
    stop();
    const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(localUrl);
    if (!match || +match[1] > 65535 || !+match[1] || !key) throw Error('请启动支持中继的本机助手服务');
    const config = load();
    if (config.info.expired) throw Error('请更新过期证书');
    const server = bridge('host',config.credentials,+match[1],key);
    const current = run = {key,localUrl,server, info:config.info, phase:'starting', failures:0, sockets:new Set()};
    server.on('connection', socket => {
      if (current !== run) return socket.destroy();
      current.sockets.add(socket);
      socket.once('close', () => current.sockets.delete(socket));
    });
    current.expiration = setInterval(() => {
      if (run === current && Date.now() >= current.info.expiry) stop('中继证书过期');
    }, 10000);
    server.on('error', () => { if (current === run) stop('无法启动本机 TLS 监听'); });
    function connect() {
      if (current !== run) { server.close(); return; }
      current.phase = 'starting';
      let child;
      try { child = current.child = launch(config, server.address().port); }
      catch { stop('无法启动系统 OpenSSH'); return; }
      let output = '', readyAt = 0;
      current.handshake = setTimeout(() => { if (run === current && child === current.child) child.kill(); }, 20000);
      child.stderr.on('data', chunk => {
        if (current !== run || child !== current.child || readyAt) return;
        output = (output + chunk.toString()).slice(-8192);
        if (/remote forward success for: listen (?:127\.0\.0\.1:)?47831\b/i.test(output)) {
          clearTimeout(current.handshake);
          readyAt = Date.now();
          current.phase = 'online';
        }
      });
      child.on('error', () => { if (current === run) stop('系统 OpenSSH 不可用'); });
      child.once('close', () => {
        if (current !== run) return;
        clearTimeout(current.handshake);
        if (readyAt && Date.now() - readyAt >= 60000) current.failures = 0;
        if (++current.failures > 6) return stop('重连失败，请检查服务器、固定公钥及 47831 端口');
        current.phase = 'retry';
        current.retry = setTimeout(connect, Math.min(30000, 1000 * 2 ** current.failures));
      });
    }
    server.listen(0,'127.0.0.1',connect);
  }
  function check(url, identity) {
    if (run && (run.localUrl !== url || run.key !== identity)) stop('本机服务已变更，请重新开启中继');
  }
  return {start,stop,status,check};
}
