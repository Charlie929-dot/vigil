import { DEFAULT_SERVER_PORT } from './limits.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function proof(secret, message) {
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

export async function control(directory, port, action) {
  if (!['status', 'stop'].includes(action)) throw new Error('Expected status or stop');
  const { adminToken } = JSON.parse(fs.readFileSync(path.join(directory, 'state.json'), 'utf8'));
  const url = 'http://127.0.0.1:' + Number(port);
  const challenge = crypto.randomUUID();
  const options = { redirect: 'error', signal: AbortSignal.timeout(5000) };
  const { runtime } = await (await fetch(url + '/health?challenge=' + challenge, options)).json();
  if (!runtime?.background || runtime.proof !== proof(adminToken, 'status:' + challenge + ':' + runtime.boot + ':true')) {
    throw new Error('未找到匹配的独立 Guardian');
  }
  if (action === 'stop') {
    const response = await fetch(url + '/api/guardian/stop', { ...options, redirect: 'error', method: 'POST',
      headers: { Authorization: 'Bearer ' + proof(adminToken, 'stop:' + runtime.boot) } });
    if (!response.ok) throw new Error('停止请求失败');
    await response.text();
  }
  return { boot: runtime.boot, background: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , action, dir, port = String(DEFAULT_SERVER_PORT)] = process.argv;
  if (!dir) throw new Error('用法：node server/service-control.mjs status|stop 数据目录 [端口]');
  console.log(action, await control(dir, port, action));
}
