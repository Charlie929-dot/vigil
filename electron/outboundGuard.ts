import dns from 'node:dns/promises';
import net from 'node:net';

const BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function stripHost(raw: string): string {
  return String(raw || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = stripHost(hostname);
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

export function isLoopbackAddress(address: string): boolean {
  const ip = stripHost(address);
  if (net.isIPv4(ip)) return ip.startsWith('127.');
  if (net.isIPv6(ip)) return ip === '::1' || /^::ffff:127\./.test(ip);
  return false;
}

function ipv4ToInternal(parts: number[]): number {
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function isBlockedOutboundAddress(address: string): boolean {
  const ip = stripHost(address);
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const value = ipv4ToInternal(parts);
    // 169.254.0.0/16 link-local (includes 169.254.169.254 cloud metadata)
    if (parts[0] === 169 && parts[1] === 254) return true;
    // Common cloud metadata endpoints and unspecified/broadcast ranges
    if (ip === '100.100.100.200' || ip === '168.63.129.16') return true;
    if (value === 0) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mappedDotted) return isBlockedOutboundAddress(mappedDotted[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      const lo = Number.parseInt(mappedHex[2], 16);
      return isBlockedOutboundAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // fe80::/10 link-local
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
    // AWS IPv6 metadata endpoint / unspecified
    if (ip === 'fd00:ec2::254' || ip === '::') return true;
    return false;
  }
  return false;
}

export async function assertOutboundUrl(
  rawUrl: string,
  opts?: { requireHttpsUnlessLoopback?: boolean },
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('服务器地址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅支持 http/https 服务器地址');
  }
  if (url.username || url.password) {
    throw new Error('服务器地址不能包含内嵌凭证');
  }
  const host = stripHost(url.hostname);
  if (!host) throw new Error('服务器地址缺少主机名');
  if (BLOCKED_METADATA_HOSTNAMES.has(host) || host.endsWith('.internal') && host.startsWith('metadata.')) {
    throw new Error('目标地址属于受限元数据主机，已拒绝访问');
  }
  if (opts?.requireHttpsUnlessLoopback && url.protocol === 'http:' && !isLoopbackHostname(host)) {
    throw new Error('远程服务器连接必须使用 HTTPS（仅回环地址允许 HTTP）');
  }
  if (isLoopbackHostname(host)) return url;

  let addresses: string[] = [];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    let resolved: { address: string; family: number }[];
    try {
      resolved = await dns.lookup(host, { all: true, verbatim: true });
    } catch {
      throw new Error('无法解析服务器主机名');
    }
    addresses = resolved.map((entry) => entry.address);
  }
  if (addresses.length === 0) throw new Error('无法解析服务器主机名');
  if (addresses.some((address) => isBlockedOutboundAddress(address))) {
    throw new Error('目标地址属于链路本地或云元数据网段，已拒绝访问');
  }
  return url;
}
