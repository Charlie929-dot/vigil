// Also embedded verbatim in the upgrade prompt for clients predating --upgrade.
// Keep this module self-contained and do not import files from an old installation.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

export const ADAPTER_FILES = Object.freeze([
  'package.json', 'companion-mcp.mjs', 'companion-profile.mjs', 'companion-upgrade.mjs',
  'mcp-rpc.mjs', 'assistant-catalog.mjs', 'assistant-discovery.mjs', 'assistant-dispatch.mjs',
  'version.mjs', 'limits.js',
]);

export function checkSafeDirs(start, label = '父目录') {
  if (!process.getuid) return { ok: true };
  const uid = process.getuid();
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    let stat;
    try { stat = fs.lstatSync(dir); }
    catch { return { ok: false, error: '无法检查' + label + ' ' + dir }; }
    if (!stat.isDirectory() || ![0, uid].includes(stat.uid) || (stat.mode & 0o022)) {
      return { ok: false, error: label + ' ' + dir + ' 必须归属当前用户或 root、非符号链接且禁止组/其他用户写入' };
    }
    if (path.dirname(dir) === dir) return { ok: true };
  }
}

export async function installAdapter(dir, download) {
  const check = checkSafeDirs(dir);
  if (!check.ok) throw new Error(check.error);
  const manifest = JSON.parse((await download('manifest.json')).toString('utf8'));
  if (!Array.isArray(manifest?.files) || manifest.files.length !== ADAPTER_FILES.length ||
      !ADAPTER_FILES.every(file => manifest.files.includes(file) &&
        typeof manifest.checksums?.[file] === 'string' && /^[a-f0-9]{64}$/.test(manifest.checksums[file]))) {
    throw new Error('服务端返回的适配器清单无效');
  }
  const stage = fs.mkdtempSync(path.join(dir, '.upgrade-'));
  const installed = [];
  try {
    for (const file of ADAPTER_FILES) {
      const bytes = await download(file);
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== manifest.checksums[file]) {
        throw new Error('校验和不匹配：' + file);
      }
      fs.writeFileSync(path.join(stage, file), bytes, { mode: 0o600, flag: 'wx' });
    }
    const checked = checkSafeDirs(dir);
    if (!checked.ok) throw new Error(checked.error);
    for (const file of ADAPTER_FILES) {
      const dst = path.join(dir, file);
      const original = fs.lstatSync(dst, { throwIfNoEntry: false });
      if (original && !original.isFile()) throw new Error('无效的安装目标：' + file);
      const backup = original && path.join(stage, file + '.old');
      if (backup) fs.linkSync(dst, backup);
      fs.renameSync(path.join(stage, file), dst);
      installed.push({ dst, backup });
    }
    return { ok: true, upgraded: true, toVersion: String(manifest.version || ''), files: ADAPTER_FILES };
  } catch (error) {
    for (const { dst, backup } of installed.reverse()) {
      if (backup) fs.renameSync(backup, dst);
      else fs.unlinkSync(dst);
    }
    throw error;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
