import { extractHostname } from '../../server/policy';

// Common two-label public suffixes so registrable host extraction keeps eTLD+1 cleanly.
const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'net.uk',
  'com.cn',
  'edu.cn',
  'gov.cn',
  'org.cn',
  'net.cn',
  'ac.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'ac.jp',
  'com.au',
  'org.au',
  'edu.au',
  'gov.au',
  'net.au',
  'com.hk',
  'edu.hk',
  'org.hk',
  'gov.hk',
  'com.tw',
  'edu.tw',
  'org.tw',
  'gov.tw',
  'com.sg',
  'edu.sg',
  'org.sg',
  'gov.sg',
  'co.kr',
  'or.kr',
  'ac.kr',
  'go.kr',
  'com.br',
  'org.br',
  'gov.br',
  'co.in',
  'org.in',
  'ac.in',
  'gov.in',
  'co.nz',
  'org.nz',
  'com.mx',
  'com.tr',
  'co.za',
]);

function isIpOrLocalHost(host: string): boolean {
  if (!host) return true;
  if (host === 'localhost') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(':')) return true; // IPv6
  return false;
}

/**
 * Extract top-level / registrable hostname (eTLD+1), stripping scheme, credentials,
 * port, path, query string, fragment, and deep subdomains.
 */
export function extractRegistrableHost(raw: string | undefined | null): string {
  const host = extractHostname(raw || '');
  if (!host) return '';
  if (isIpOrLocalHost(host)) return host;

  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return labels.slice(-2).join('.');
}

const URL_STOP_CHARS = `\\s"'<>\\)\\]\\}，。；：、！？\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef`;
const HTTP_URL_RE = new RegExp(`https?:\\/\\/[^${URL_STOP_CHARS}]+`, 'gi');
const FILE_FTP_URL_RE = new RegExp(`(?:file|ftp|ftps):\\/\\/[^${URL_STOP_CHARS}]+`, 'gi');
const MAILTO_URL_RE = new RegExp(`mailto:[^${URL_STOP_CHARS}]+`, 'gi');
const WIN_OR_UNC_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:[A-Za-z]:\\\\|\\\\\\\\[^\\\\${URL_STOP_CHARS}]+\\\\)[^${URL_STOP_CHARS}]+`,
  'g',
);
const BARE_DOMAIN_WITH_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9@._/-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,24}(?::\\d{1,5})?(?:\\/[^${URL_STOP_CHARS}]*|\\?[^${URL_STOP_CHARS}]*)`,
  'gi',
);

/**
 * Redact URLs, file/ftp/mailto links, local/UNC file paths, and bare domains with paths
 * embedded in text (including when directly adjacent to CJK characters).
 */
export function stripUrlsInText(text: string): string {
  let out = String(text || '');
  out = out.replace(HTTP_URL_RE, (match) => {
    const cleanHost = extractRegistrableHost(match);
    return cleanHost || '[redacted-url]';
  });
  out = out.replace(FILE_FTP_URL_RE, '[redacted-url]');
  out = out.replace(MAILTO_URL_RE, '[redacted-email]');
  out = out.replace(WIN_OR_UNC_PATH_RE, '[redacted-path]');
  out = out.replace(BARE_DOMAIN_WITH_PATH_RE, (match) => {
    const cleanHost = extractRegistrableHost(match);
    return cleanHost || '[redacted-url]';
  });
  return out;
}

