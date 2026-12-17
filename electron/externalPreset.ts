import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractHostname, isValidDomainHost, normalizeProcessName, parseClockMinutes } from './policyEval';
import type { ExternalLocalPreset } from './sharedTypes';

export function isUnsafePresetPath(rawPath: string): boolean {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return false;
  if (trimmed.includes('\0')) return true;
  // Reject UNC network paths (\\server\share, //server/share, mixed slashes)
  // and Windows extended/device namespace paths (\\?\..., \\.\...) to prevent NTLM leakage.
  if (/^([\\/]{2}|\\\\[?.][\\/])/.test(trimmed)) return true;
  // Reject URI schemes (file://, smb://, http://, etc.) while allowing Windows drive letters (C:\...)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) return true;
  return false;
}

function expandHome(filePath: string): string {
  const trimmed = String(filePath || '').trim();
  if (!trimmed || isUnsafePresetPath(trimmed)) return '';
  let resolved: string;
  if (trimmed === '~') {
    resolved = os.homedir();
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    resolved = path.join(os.homedir(), trimmed.slice(2));
  } else {
    resolved = path.resolve(trimmed);
  }
  if (isUnsafePresetPath(resolved)) return '';
  if (process.platform === 'win32' && !/^[a-zA-Z]:\\/.test(resolved)) return '';
  return resolved;
}

function parseDomainList(input: unknown): string[] {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;，；]+/)
      : [];
  const out = new Set<string>();
  for (const raw of items) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const clean =
      extractHostname(trimmed) ||
      trimmed
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^[^/@?#]*@/, '')
        .replace(/[/?#].*$/, '')
        .replace(/:\d+$/, '')
        .replace(/\.+$/, '');
    if (clean && isValidDomainHost(clean)) {
      out.add(clean);
    }
  }
  return [...out];
}

function parseProcessList(input: unknown): string[] {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;，；]+/)
      : [];
  const out = new Set<string>();
  for (const raw of items) {
    const clean = normalizeProcessName(String(raw || ''));
    if (clean) out.add(clean);
  }
  return [...out];
}

/**
 * Load optional external local preset from VIGIL_PRESET_FILE (or ~/.vigil/personal-preset.json)
 * and merge VIGIL_ASSISTANT_DOMAINS env var if present.
 */
export function loadExternalLocalPreset(
  env: NodeJS.ProcessEnv = process.env,
  defaultPresetPath = path.join(os.homedir(), '.vigil', 'personal-preset.json'),
): ExternalLocalPreset {
  const empty: ExternalLocalPreset = {
    available: false,
    source: '',
    name: '本地自定义预设',
    assistantDomains: [],
    allowedDomains: [],
    blockedDomains: [],
    allowedApps: [],
    blockedApps: [],
    agentApps: [],
  };

  const explicitFile = String(env.VIGIL_PRESET_FILE || '').trim();
  const candidatePath = explicitFile
    ? expandHome(explicitFile)
    : isUnsafePresetPath(defaultPresetPath)
      ? ''
      : defaultPresetPath;
  const envAssistantDomains = parseDomainList(env.VIGIL_ASSISTANT_DOMAINS || '');

  let fileData: Record<string, any> | null = null;
  let loadedPath = '';

  if (candidatePath && fs.existsSync(candidatePath)) {
    try {
      const stat = fs.statSync(candidatePath);
      if (stat.isFile() && stat.size <= 512 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileData = parsed as Record<string, any>;
          loadedPath = candidatePath;
        }
      }
    } catch {
      // Ignore malformed external preset file rather than crashing startup
    }
  }

  if (!fileData && envAssistantDomains.length === 0) {
    return empty;
  }

  const assistantDomains = Array.from(
    new Set([
      ...parseDomainList(fileData?.assistantDomains ?? fileData?.assistant_domains),
      ...envAssistantDomains,
    ]),
  );

  const allowedDomains = parseDomainList(fileData?.allowedDomains ?? fileData?.allowed_domains);
  const blockedDomains = parseDomainList(fileData?.blockedDomains ?? fileData?.blocked_domains);
  const allowedApps = parseProcessList(fileData?.allowedApps ?? fileData?.allowed ?? fileData?.allowed_apps);
  const blockedApps = parseProcessList(fileData?.blockedApps ?? fileData?.patterns ?? fileData?.blocked_apps);
  const agentApps = parseProcessList(fileData?.agentApps ?? fileData?.agent_apps);

  const rawLimit = fileData?.dailyLimitMinutes ?? fileData?.daily_limit_minutes;
  const dailyLimitRaw =
    rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== ''
      ? Number(rawLimit)
      : NaN;
  const dailyLimitMinutes =
    Number.isFinite(dailyLimitRaw) && dailyLimitRaw >= 0 && dailyLimitRaw <= 1440
      ? Math.round(dailyLimitRaw)
      : undefined;

  let curfew: ExternalLocalPreset['curfew'];
  if (fileData?.curfew && typeof fileData.curfew === 'object') {
    const nextCurfew: NonNullable<ExternalLocalPreset['curfew']> = {};
    if (typeof fileData.curfew.enabled === 'boolean') nextCurfew.enabled = fileData.curfew.enabled;
    if (typeof fileData.curfew.weekdayStart === 'string' && parseClockMinutes(fileData.curfew.weekdayStart) >= 0) {
      nextCurfew.weekdayStart = fileData.curfew.weekdayStart.trim();
    }
    if (typeof fileData.curfew.weekendStart === 'string' && parseClockMinutes(fileData.curfew.weekendStart) >= 0) {
      nextCurfew.weekendStart = fileData.curfew.weekendStart.trim();
    }
    if (typeof fileData.curfew.end === 'string' && parseClockMinutes(fileData.curfew.end) >= 0) {
      nextCurfew.end = fileData.curfew.end.trim();
    }
    if (Object.keys(nextCurfew).length > 0) {
      curfew = nextCurfew;
    }
  }

  return {
    available: true,
    source: loadedPath || 'env:VIGIL_ASSISTANT_DOMAINS',
    name: String(fileData?.name || fileData?.presetName || '本地自定义预设').trim() || '本地自定义预设',
    assistantDomains,
    allowedDomains,
    blockedDomains,
    allowedApps,
    blockedApps,
    agentApps,
    ...(dailyLimitMinutes !== undefined ? { dailyLimitMinutes } : {}),
    ...(curfew ? { curfew } : {}),
  };
}
