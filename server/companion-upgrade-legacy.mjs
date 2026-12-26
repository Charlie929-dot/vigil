// Appended to companion-upgrade.mjs in the prompt, run via node --input-type=module.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

const dir = process.env.DIR;
const safe = checkSafeDirs(dir);
if (!safe.ok) throw new Error(safe.error);
for (const file of [...ADAPTER_FILES, 'vigil.env', 'install-service.sh', 'vigil-upgrade']) {
  const stat = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || (process.getuid && (![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o022))))) {
    throw new Error('安装文件权限不安全：' + file);
  }
}
process.chdir(dir);
if (fs.existsSync('companion-upgrade.mjs') && fs.existsSync('vigil-upgrade')) {
  execFileSync('sh', ['./vigil-upgrade'], { stdio: 'inherit' });
} else {
  // Read only known bootstrap assignments. Never evaluate an old shell configuration.
  const env = {};
  for (const line of fs.readFileSync('vigil.env', 'utf8').split(/\r?\n/)) {
    const match = /^(VIGIL_[A-Z_]+)='(.*)'$/.exec(line);
    if (match) env[match[1]] = match[2].replaceAll("'\\''", "'");
  }
  const base = env.VIGIL_SERVER_URL;
  const url = new URL(base);
  const local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port;
  if (url.origin !== base || !(local || (url.protocol === 'https:' && url.hostname.endsWith('.ts.net')))) {
    throw new Error('无效的 VIGIL 地址');
  }
  if (env.VIGIL_PROXY || env.VIGIL_PROXY_FILE) throw new Error('旧版升级需要直连 VIGIL 私网，已停止。');
  const address = local ? url.hostname : (await dns.lookup(url.hostname, { all: true })).find(({ address }) =>
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) || /^fd7a:115c:a1e0:/i.test(address))?.address;
  if (!address) throw new Error('Serve 地址未解析到 Tailscale 私网');
  const request = (route, bearer, payload) => new Promise((resolve, reject) => {
    const req = (local ? http : https).request(base + '/api/companion/' + route, {
      agent: false, method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(15000),
      lookup: (_, __, done) => done(null, address, address.includes(':') ? 6 : 4),
      autoSelectFamily: false,
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
        'X-Vigil-Route': local ? 'loopback' : 'serve' },
    }, async res => {
      try {
        if (res.statusCode !== 200) {
          res.destroy();
          throw Object.assign(new Error('升级请求失败 HTTP ' + res.statusCode), { status: res.statusCode });
        }
        const chunks = [];
        let size = 0;
        for await (const bytes of res) {
          if ((size += bytes.length) > 1048576) throw new Error('升级响应过大');
          chunks.push(bytes);
        }
        resolve(Buffer.concat(chunks));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(payload && JSON.stringify(payload));
  });
  const key = env.VIGIL_COMPANION_PROFILE_KEY;
  const { companionProfile } = await import('./companion-profile.mjs');
  let saved;
  try { saved = companionProfile(key, base, env.VIGIL_COMPANION_NAME, path.join(dir, 'profile'))?.read().token; }
  catch { /* A damaged local cache may still be recovered through an authenticated probe. */ }
  let credential;
  for (const token of new Set([saved, env.VIGIL_COMPANION_TOKEN, key])) {
    if (!/^[\w-]{43}$/.test(token)) continue;
    const digest = crypto.createHash('sha256').update(token).digest('hex');
    const hint = crypto.createHash('sha256').update('route:' + digest).digest('base64url');
    const nonce = crypto.randomBytes(32).toString('base64url');
    try {
      const response = JSON.parse(await request('pair', hint, { action: 'probe', nonce }));
      if (response.proof !== crypto.createHmac('sha256', digest).update('route:' + nonce).digest('hex')) break;
      credential = token;
      break;
    } catch (error) { if (error.status !== 401) throw error; }
  }
  if (!credential) throw new Error('未通过配对身份校验，已停止。');
  const result = await installAdapter(dir, file => request('adapter/' + file, credential));
  if (!fs.existsSync('vigil-upgrade')) {
    const node = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync('vigil-upgrade', [
      '#!/bin/sh', 'set -eu', 'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'unset VIGIL_COMPANION_TOKEN VIGIL_COMPANION_TOKEN_FILE VIGIL_COMPANION_JOIN',
      'set -a', '. "$DIR/vigil.env"', 'set +a',
      node + ' "$DIR/companion-mcp.mjs" --upgrade',
      'if [ -x "$DIR/install-service.sh" ]; then sh "$DIR/install-service.sh" --restart >&2; fi', '',
    ].join('\n'), { mode: 0o700, flag: 'wx' });
  }
  console.log(JSON.stringify(result));
  if (fs.existsSync('install-service.sh')) execFileSync('sh', ['./install-service.sh', '--restart'], { stdio: 'inherit' });
}
