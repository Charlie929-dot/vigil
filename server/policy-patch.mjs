import { normalizeDomainList, normalizeProcessName, normalizeTasks, parseClockMinutes } from './policy.mjs';
import { ruleNumberRanges, ruleTextLimits } from './rule-changes.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

export function sanitizePolicyPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('Invalid policy payload'), { statusCode: 400 });
  }
  const bad = (msg) => Object.assign(new Error(msg), { statusCode: 400 });
  const next = { ...current };

  if (patch.mode !== undefined) {
    if (patch.mode !== 'whitelist' && patch.mode !== 'blacklist') throw bad('Invalid policy mode');
    next.mode = patch.mode;
  }
  if (patch.presetName !== undefined) next.presetName = String(patch.presetName).slice(0, 60);
  if (patch.agentName !== undefined) next.agentName = String(patch.agentName).slice(0, 48);
  if (patch.title !== undefined) next.title = String(patch.title).slice(0, ruleTextLimits.title);
  if (patch.message !== undefined) next.message = String(patch.message).slice(0, ruleTextLimits.message);

  if (patch.allowed !== undefined) {
    if (!Array.isArray(patch.allowed)) throw bad('allowed must be an array');
    next.allowed = [...new Set(patch.allowed.map((a) => normalizeProcessName(a)).filter(Boolean))];
  }
  if (patch.blockedApps !== undefined) {
    if (!Array.isArray(patch.blockedApps)) throw bad('blockedApps must be an array');
    next.blockedApps = [...new Set(patch.blockedApps.map((a) => normalizeProcessName(a)).filter(Boolean))];
  }
  if (patch.patterns !== undefined) {
    if (!Array.isArray(patch.patterns)) throw bad('patterns must be an array');
    next.patterns = [...new Set(patch.patterns.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))];
  }
  if (patch.allowedTitles !== undefined) {
    if (!Array.isArray(patch.allowedTitles)) throw bad('allowedTitles must be an array');
    next.allowedTitles = [...new Set(patch.allowedTitles.map((t) => String(t || '').trim()).filter(Boolean))];
  }
  if (patch.allowedDomains !== undefined) {
    if (!Array.isArray(patch.allowedDomains)) throw bad('allowedDomains must be an array');
    next.allowedDomains = normalizeDomainList(patch.allowedDomains);
  }
  if (patch.blockedDomains !== undefined) {
    if (!Array.isArray(patch.blockedDomains)) throw bad('blockedDomains must be an array');
    next.blockedDomains = normalizeDomainList(patch.blockedDomains);
  }
  if (patch.allowedFrameDomains !== undefined) {
    if (!Array.isArray(patch.allowedFrameDomains)) throw bad('allowedFrameDomains must be an array');
    next.allowedFrameDomains = normalizeDomainList(patch.allowedFrameDomains);
  }
  if (patch.assistantDomains !== undefined) {
    if (!Array.isArray(patch.assistantDomains) && typeof patch.assistantDomains !== 'string') {
      throw bad('assistantDomains must be an array or string');
    }
    next.assistantDomains = normalizeDomainList(patch.assistantDomains);
  }
  if (patch.tasks !== undefined) {
    if (!Array.isArray(patch.tasks)) throw bad('tasks must be an array');
    next.tasks = normalizeTasks(patch.tasks);
  }

  const numField = (key) => {
    const [min, max] = ruleNumberRanges[key];
    if (patch[key] !== undefined) {
      const v = Number(patch[key]);
      if (!Number.isFinite(v)) throw bad(`Invalid ${key}`);
      next[key] = Math.max(min, Math.min(max, Math.round(v)));
    }
  };
  for (const key of Object.keys(ruleNumberRanges)) numField(key);

  if (patch.curfew !== undefined) {
    if (!patch.curfew || typeof patch.curfew !== 'object' || Array.isArray(patch.curfew)) {
      throw bad('curfew must be an object');
    }
    const mergedCurfew = { ...current.curfew };
    if (patch.curfew.enabled !== undefined) mergedCurfew.enabled = Boolean(patch.curfew.enabled);
    for (const f of ['weekdayStart', 'weekendStart', 'end']) {
      if (patch.curfew[f] !== undefined) {
        if (typeof patch.curfew[f] !== 'string' || parseClockMinutes(patch.curfew[f]) < 0) {
          throw bad(`Invalid curfew.${f}`);
        }
        mergedCurfew[f] = patch.curfew[f].trim();
      }
    }
    next.curfew = mergedCurfew;
  }

  if (patch.appGroups !== undefined) {
    if (!Array.isArray(patch.appGroups)) throw bad('appGroups must be an array');
    const seenGroupApps = new Set();
    next.appGroups = patch.appGroups.map((g, idx) => {
      if (!g || typeof g !== 'object' || !g.id || !Array.isArray(g.apps)) {
        throw bad('Invalid appGroups entry');
      }
      const start = typeof g.start === 'string' && parseClockMinutes(g.start) >= 0 ? g.start.trim() : '00:00';
      const end = typeof g.end === 'string' && parseClockMinutes(g.end) >= 0 ? g.end.trim() : '00:00';
      const mins = Number(g.minutes ?? 0);
      if (!Number.isFinite(mins) || mins < 0 || mins > 1440) throw bad('Invalid appGroups.minutes');
      const cleanId = String(g.id).trim().slice(0, 40);
      if (!cleanId || FORBIDDEN_OBJECT_KEYS.has(cleanId)) {
        throw bad('Invalid appGroups.id');
      }
      const dedupedApps = [];
      for (const rawApp of g.apps) {
        const proc = normalizeProcessName(rawApp);
        if (!proc || seenGroupApps.has(proc)) continue;
        seenGroupApps.add(proc);
        dedupedApps.push(proc);
      }
      return {
        id: cleanId,
        label: String(g.label || g.id).trim().slice(0, 40),
        apps: dedupedApps,
        start,
        end,
        minutes: Math.round(mins),
        usedMinutes: Number.isFinite(Number(g.usedMinutes)) ? Math.max(0, Number(g.usedMinutes)) : 0,
        color: typeof g.color === 'string' && g.color.trim() ? g.color.trim() : ['#C85A32', '#2A6F5B', '#4E6B8A'][idx % 3],
      };
    });
  }

  return next;
}
