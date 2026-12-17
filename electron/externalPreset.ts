import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidDomainHost, normalizeProcessName } from './policyEval';
import type { ExternalLocalPreset } from './sharedTypes';

function expandHome(filePath: string): string {
  const trimmed = String(filePath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function parseDomainList(input: unknown): string[] {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;，；]+/)
      : [];
  const out = new Set<string>();
  for (const raw of items) {
    const clean = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/?#].*$/, '')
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
  const candidatePath = explicitFile ? expandHome(explicitFile) : defaultPresetPath;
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

  const dailyLimitRaw = Number(fileData?.dailyLimitMinutes ?? fileData?.daily_limit_minutes);
  const dailyLimitMinutes =
    Number.isFinite(dailyLimitRaw) && dailyLimitRaw >= 0 && dailyLimitRaw <= 1440
      ? Math.round(dailyLimitRaw)
      : undefined;

  let curfew: ExternalLocalPreset['curfew'];
  if (fileData?.curfew && typeof fileData.curfew === 'object') {
    curfew = {};
    if (typeof fileData.curfew.enabled === 'boolean') curfew.enabled = fileData.curfew.enabled;
    if (typeof fileData.curfew.weekdayStart === 'string') curfew.weekdayStart = fileData.curfew.weekdayStart;
    if (typeof fileData.curfew.weekendStart === 'string') curfew.weekendStart = fileData.curfew.weekendStart;
    if (typeof fileData.curfew.end === 'string') curfew.end = fileData.curfew.end;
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
