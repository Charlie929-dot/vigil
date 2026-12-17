import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
  parseClockMinutes,
} from './policy.mjs';

function expandHomePath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (clean === '~') return os.homedir();
  if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    return path.join(os.homedir(), clean.slice(2));
  }
  return clean;
}

function normalizeProcessList(entries) {
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries.map((item) => normalizeProcessName(item)).filter(Boolean))];
}

/**
 * Load external local preset overrides from `VIGIL_PRESET_FILE` and `VIGIL_ASSISTANT_DOMAINS`.
 * Never committed to the repository; safe to call on startup or from setup endpoints.
 */
export function loadExternalPreset({ env = process.env, presetFile } = {}) {
  const envAssistantDomains = normalizeDomainList(env?.VIGIL_ASSISTANT_DOMAINS || '');
  const resolvedFile = expandHomePath(presetFile ?? env?.VIGIL_PRESET_FILE ?? '');

  let fileData = null;
  let fileLoaded = false;
  let fileError = '';

  if (resolvedFile) {
    try {
      if (fs.existsSync(resolvedFile)) {
        const raw = fs.readFileSync(resolvedFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileData = parsed;
          fileLoaded = true;
        } else {
          fileError = 'Preset file must contain a JSON object';
        }
      }
    } catch (err) {
      fileError = err instanceof Error ? err.message : String(err);
    }
  }

  const fileAssistantDomains = normalizeDomainList(fileData?.assistantDomains);
  const assistantDomains = normalizeDomainList([...fileAssistantDomains, ...envAssistantDomains]);
  const allowedDomains = normalizeDomainList(fileData?.allowedDomains);
  const blockedDomains = normalizeDomainList(fileData?.blockedDomains);
  const allowedFrameDomains = normalizeDomainList(fileData?.allowedFrameDomains);
  const allowedApps = normalizeProcessList(fileData?.allowedApps ?? fileData?.allowed);
  const blockedApps = normalizeProcessList(fileData?.blockedApps ?? fileData?.patterns);
  const agentApps = normalizeProcessList(fileData?.agentApps);
  const allowedTitles = Array.isArray(fileData?.allowedTitles)
    ? [...new Set(fileData.allowedTitles.map((t) => String(t || '').trim()).filter(Boolean))]
    : [];
  const tasks = normalizeTasks(fileData?.tasks);

  let curfew;
  if (fileData?.curfew && typeof fileData.curfew === 'object') {
    const c = fileData.curfew;
    curfew = {};
    if (typeof c.enabled === 'boolean') curfew.enabled = c.enabled;
    if (typeof c.weekdayStart === 'string' && parseClockMinutes(c.weekdayStart) >= 0) {
      curfew.weekdayStart = c.weekdayStart.trim();
    }
    if (typeof c.weekendStart === 'string' && parseClockMinutes(c.weekendStart) >= 0) {
      curfew.weekendStart = c.weekendStart.trim();
    }
    if (typeof c.end === 'string' && parseClockMinutes(c.end) >= 0) {
      curfew.end = c.end.trim();
    }
    if (Object.keys(curfew).length === 0) curfew = undefined;
  }

  const dailyLimitRaw = fileData?.dailyLimitMinutes;
  const dailyLimitMinutes =
    dailyLimitRaw !== undefined && Number.isFinite(Number(dailyLimitRaw))
      ? Math.max(0, Math.min(1440, Math.round(Number(dailyLimitRaw))))
      : undefined;

  const mode =
    fileData?.mode === 'whitelist' || fileData?.mode === 'blacklist' ? fileData.mode : undefined;

  const appGroups = Array.isArray(fileData?.appGroups)
    ? fileData.appGroups
        .filter((g) => g && typeof g === 'object' && g.id)
        .map((g, idx) => ({
          id: String(g.id).trim().slice(0, 40),
          label: String(g.label || g.id).trim().slice(0, 40),
          apps: normalizeProcessList(g.apps),
          start: typeof g.start === 'string' && parseClockMinutes(g.start) >= 0 ? g.start.trim() : '00:00',
          end: typeof g.end === 'string' && parseClockMinutes(g.end) >= 0 ? g.end.trim() : '00:00',
          minutes: Number.isFinite(Number(g.minutes)) ? Math.max(0, Math.min(1440, Math.round(Number(g.minutes)))) : 0,
          usedMinutes: 0,
          color: typeof g.color === 'string' && g.color.trim() ? g.color.trim() : ['#C85A32', '#2A6F5B', '#4E6B8A'][idx % 3],
        }))
    : undefined;

  const available = fileLoaded || envAssistantDomains.length > 0;
  const source =
    fileLoaded && envAssistantDomains.length > 0
      ? 'file+env'
      : fileLoaded
        ? 'file'
        : envAssistantDomains.length > 0
          ? 'env'
          : 'none';
  const name =
    String(fileData?.presetName || fileData?.name || '').trim().slice(0, 48) ||
    (fileLoaded ? '本地自定义预设' : envAssistantDomains.length > 0 ? '环境变量预设' : '');

  return {
    available,
    source,
    name,
    presetName: name,
    mode,
    assistantDomains,
    allowedDomains,
    blockedDomains,
    allowedFrameDomains,
    allowedApps,
    blockedApps,
    agentApps,
    allowedTitles,
    appGroups,
    dailyLimitMinutes,
    curfew,
    tasks,
    ...(fileError ? { error: fileError } : {}),
  };
}

/**
 * Apply a loaded external preset onto a base PolicyConfig (returns a new PolicyConfig).
 */
export function applyExternalPresetToPolicy(basePolicy, externalPreset) {
  const next = structuredClone(basePolicy);
  if (!externalPreset || !externalPreset.available) return next;

  if (externalPreset.name) next.presetName = externalPreset.name;
  if (externalPreset.mode) next.mode = externalPreset.mode;
  if (externalPreset.assistantDomains?.length) {
    next.assistantDomains = normalizeDomainList([
      ...(next.assistantDomains || []),
      ...externalPreset.assistantDomains,
    ]);
  }
  if (externalPreset.allowedDomains?.length) {
    next.allowedDomains = normalizeDomainList([
      ...(next.allowedDomains || []),
      ...externalPreset.allowedDomains,
    ]);
  }
  if (externalPreset.blockedDomains?.length) {
    next.blockedDomains = normalizeDomainList([
      ...(next.blockedDomains || []),
      ...externalPreset.blockedDomains,
    ]);
  }
  if (externalPreset.allowedFrameDomains?.length) {
    next.allowedFrameDomains = normalizeDomainList([
      ...(next.allowedFrameDomains || []),
      ...externalPreset.allowedFrameDomains,
    ]);
  }
  if (externalPreset.allowedApps?.length) {
    next.allowed = [...new Set([...(next.allowed || []), ...externalPreset.allowedApps])];
  }
  if (externalPreset.blockedApps?.length) {
    next.patterns = [...new Set([...(next.patterns || []), ...externalPreset.blockedApps])];
  }
  if (externalPreset.allowedTitles?.length) {
    next.allowedTitles = [...new Set([...(next.allowedTitles || []), ...externalPreset.allowedTitles])];
  }
  if (externalPreset.dailyLimitMinutes !== undefined) {
    next.dailyLimitMinutes = externalPreset.dailyLimitMinutes;
  }
  if (externalPreset.curfew) {
    next.curfew = { ...next.curfew, ...externalPreset.curfew };
  }
  if (externalPreset.tasks?.length) {
    next.tasks = normalizeTasks(externalPreset.tasks);
  }

  if (Array.isArray(externalPreset.appGroups) && externalPreset.appGroups.length > 0) {
    next.appGroups = structuredClone(externalPreset.appGroups);
  } else if (externalPreset.agentApps?.length) {
    const existing = next.appGroups.find((g) => g.id === 'ai-agents');
    if (existing) {
      existing.apps = [...new Set(externalPreset.agentApps)];
    } else {
      next.appGroups.push({
        id: 'ai-agents',
        label: 'AI Agent 应用',
        apps: [...new Set(externalPreset.agentApps)],
        start: '00:00',
        end: '00:00',
        minutes: 0,
        usedMinutes: 0,
        color: '#C85A32',
      });
    }
  }

  return next;
}
