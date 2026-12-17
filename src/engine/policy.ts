import type { ParsedStatusSnapshot, PolicyConfig } from '../types';
import { normalizeDomainList, normalizeProcessName, normalizeTasks } from '../../server/policy';
export * from '../../server/policy';

export function serializeMcpConfigPayload(config: PolicyConfig): string {
  const payload = {
    mode: config.mode,
    patterns: config.patterns,
    allowed: config.allowed,
    allowed_titles: config.allowedTitles,
    allowed_domains: config.allowedDomains,
    assistant_domains: normalizeDomainList(config.assistantDomains),
    blocked_domains: config.blockedDomains,
    allowed_frame_domains: config.allowedFrameDomains,
    daily_limit_minutes: config.dailyLimitMinutes,
    grace_minutes: config.graceMinutes,
    grace_per_day: config.gracePerDay,
    warn_seconds: config.warnSeconds,
    alert_minutes: config.alertMinutes,
    curfew_enabled: config.curfew.enabled,
    curfew_weekday: config.curfew.weekdayStart,
    curfew_weekend: config.curfew.weekendStart,
    curfew_end: config.curfew.end,
    app_groups: config.appGroups.map((g) => ({
      id: g.id,
      apps: g.apps,
      start: g.start,
      end: g.end,
      minutes: g.minutes,
    })),
    title: config.title,
    message: config.message,
    tasks: normalizeTasks(config.tasks),
  };
  return JSON.stringify(payload, null, 2);
}

export function parseStatusTxt(rawText: string): ParsedStatusSnapshot | null {
  const map: Record<string, string> = {};
  let rawLines = 0;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rawLines++;
    const m = trimmed.match(/^([a-z0-9_.]+)=(.*)$/i);
    if (m) map[m[1].toLowerCase()] = m[2];
  }
  if (!map.updated || !Number.isFinite(Number(map.usage_minutes)) || !Number.isFinite(Number(map.daily_limit_minutes))) {
    return null;
  }
  return {
    updated: map.updated,
    usageMinutes: Number(map.usage_minutes),
    dailyLimitMinutes: Number(map.daily_limit_minutes),
    graceUsed: Number(map.grace_used ?? 0),
    gracePerDay: Number(map.grace_per_day ?? 3),
    curfewActive: map.curfew_active?.toLowerCase() === 'true',
    unlocked: map.unlocked?.toLowerCase() === 'true',
    lastBrowserUrl: map.last_browser_url,
    lastBrowserDecision: map.last_browser_decision,
    rawLines,
  };
}

export const APP_FRIENDLY_LABELS: Record<string, string> = {
  steam: 'Steam',
  discord: 'Discord',
  epicgameslauncher: 'Epic Games',
  wechat: '微信',
  qq: 'QQ',
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  deepseek: 'DeepSeek',
  ollama: 'Ollama',
  orca: 'Orca',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
  spotify: 'Spotify',
  cloudmusic: '网易云音乐',
  qqmusic: 'QQ 音乐',
  potplayer: 'PotPlayer',
  code: 'VS Code',
  obsidian: 'Obsidian',
  zotero: 'Zotero',
  winword: 'Word',
  wps: 'WPS',
  chrome: 'Chrome',
  msedge: 'Edge',
  firefox: 'Firefox',
};

export function formatAppLabel(proc: string): string {
  const clean = normalizeProcessName(proc);
  return APP_FRIENDLY_LABELS[clean] || clean || proc;
}
