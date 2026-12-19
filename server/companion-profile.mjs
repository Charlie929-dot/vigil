// Optional client-side persistence. One random key per MCP configuration.
// The file contains only an authenticated encrypted pairing session or bearer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function companionProfile(secret, base, name) {
  if (!secret) return;
  const key = Buffer.from(secret, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== secret) throw new Error('无效的助手配置');
  const directory = path.join(os.homedir(), '.vigil', 'companions');
  const file = path.join(directory, crypto.createHash('sha256').update(key).digest('hex') + '.bin');
  const context = Buffer.from(JSON.stringify(['vigil-companion-v1', base, name]));
  return {
    read() {
      if (!fs.existsSync(file)) return {};
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 4096) throw new Error('无效的配对缓存');
      const data = fs.readFileSync(file);
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(context);
      cipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'));
    },
    write(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(context);
      const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const tmp = file + '.' + crypto.randomUUID();
      try {
        fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), body]), {
          flag: 'wx',
          mode: 0o600,
        });
        fs.renameSync(tmp, file);
      } catch {
        fs.rmSync(tmp, { force: true });
        throw new Error('无法保存配对，请检查客户端存储并重新配对');
      }
    },
  };
}
