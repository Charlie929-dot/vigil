import {
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
  parseClockMinutes,
  RECOGNIZED_BROWSERS,
} from './policy.mjs';

const DOMAIN_ACTIONS = new Set(['allow', 'block', 'unallow', 'unblock']);
const APP_ACTIONS = new Set(['allow', 'block', 'block_app', 'unblock_app', 'remove']);

/**
 * Apply a stateless domain rule mutation (`allow` | `block` | `unallow` | `unblock`) onto `policy`.
 * Shared by server-signed store mutations and PA-signed MCP mutations.
 */
export function applyDomainRule(policy, { action, domain }) {
  const cleanAction = typeof action === 'string' ? action : '';
  if (!DOMAIN_ACTIONS.has(cleanAction)) {
    return { ok: false, error: `无效域名操作：${cleanAction || '(empty)'}` };
  }
  const [cleanDomain] = normalizeDomainList([String(domain || '')]);
  if (!cleanDomain) {
    return { ok: false, error: '无效域名' };
  }
  if (!Array.isArray(policy.allowedDomains)) policy.allowedDomains = [];
  if (!Array.isArray(policy.blockedDomains)) policy.blockedDomains = [];

  if (cleanAction === 'allow') {
    policy.blockedDomains = policy.blockedDomains.filter((d) => d !== cleanDomain);
    if (!policy.allowedDomains.includes(cleanDomain)) policy.allowedDomains.push(cleanDomain);
  } else if (cleanAction === 'block') {
    policy.allowedDomains = policy.allowedDomains.filter((d) => d !== cleanDomain);
    if (!policy.blockedDomains.includes(cleanDomain)) policy.blockedDomains.push(cleanDomain);
  } else if (cleanAction === 'unallow') {
    policy.allowedDomains = policy.allowedDomains.filter((d) => d !== cleanDomain);
  } else if (cleanAction === 'unblock') {
    policy.blockedDomains = policy.blockedDomains.filter((d) => d !== cleanDomain);
  }
  return { ok: true, action: cleanAction, domain: cleanDomain };
}

/**
 * Apply a stateless app rule mutation (`allow` | `block` | `block_app` | `unblock_app` | `remove`).
 * Guarantees `block` on non-browser apps clears `blockedApps` so it is not shadowed by an explicit lock.
 */
export function applyAppRule(policy, { action, processName, groupId }) {
  const cleanAction = typeof action === 'string' ? action : '';
  if (!APP_ACTIONS.has(cleanAction)) {
    return { ok: false, error: `无效应用操作：${cleanAction || '(empty)'}` };
  }
  const proc = normalizeProcessName(String(processName || ''));
  if (!proc) return { ok: false, error: '无效进程名' };
  if (!Array.isArray(policy.blockedApps)) policy.blockedApps = [];
  if (!Array.isArray(policy.allowed)) policy.allowed = [];
  if (!Array.isArray(policy.patterns)) policy.patterns = [];
  if (!Array.isArray(policy.appGroups)) policy.appGroups = [];

  const isBrowser = RECOGNIZED_BROWSERS.has(proc);

  if (cleanAction === 'allow') {
    policy.patterns = policy.patterns.filter((pat) => normalizeProcessName(pat) !== proc);
    policy.blockedApps = policy.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
    policy.appGroups = policy.appGroups.map((g) => ({
      ...g,
      apps: (g.apps || []).filter((a) => normalizeProcessName(a) !== proc),
    }));
    if (!policy.allowed.some((a) => normalizeProcessName(a) === proc)) {
      policy.allowed.push(proc);
    }
    return { ok: true, action: cleanAction, processName: proc, isBrowser, targetGroup: null };
  }

  if (cleanAction === 'block_app' || (cleanAction === 'block' && isBrowser)) {
    policy.allowed = policy.allowed.filter((a) => normalizeProcessName(a) !== proc);
    if (!policy.blockedApps.some((a) => normalizeProcessName(a) === proc)) {
      policy.blockedApps.push(proc);
    }
    return { ok: true, action: cleanAction, processName: proc, isBrowser, targetGroup: null };
  }

  if (cleanAction === 'unblock_app') {
    policy.blockedApps = policy.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
    return { ok: true, action: cleanAction, processName: proc, isBrowser, targetGroup: null };
  }

  if (cleanAction === 'block') {
    policy.allowed = policy.allowed.filter((a) => normalizeProcessName(a) !== proc);
    policy.blockedApps = policy.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
    const targetGroup = groupId
      ? policy.appGroups.find((g) => g.id === groupId)
      : policy.appGroups[0];
    if (targetGroup) {
      // Remove proc from all other appGroups so it cannot be silently shadowed across two groups.
      for (const g of policy.appGroups) {
        if (g.id === targetGroup.id) continue;
        g.apps = (g.apps || []).filter((a) => normalizeProcessName(a) !== proc);
      }
      if (!targetGroup.apps.some((a) => normalizeProcessName(a) === proc)) {
        targetGroup.apps.push(proc);
      }
    } else if (!policy.patterns.some((pat) => normalizeProcessName(pat) === proc)) {
      policy.patterns.push(proc);
    }
    return { ok: true, action: cleanAction, processName: proc, isBrowser, targetGroup: targetGroup || null };
  }

  // action === 'remove'
  policy.allowed = policy.allowed.filter((a) => normalizeProcessName(a) !== proc);
  policy.patterns = policy.patterns.filter((pat) => normalizeProcessName(pat) !== proc);
  policy.blockedApps = policy.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
  policy.appGroups = policy.appGroups.map((g) => ({
    ...g,
    apps: (g.apps || []).filter((a) => normalizeProcessName(a) !== proc),
  }));
  return { ok: true, action: cleanAction, processName: proc, isBrowser, targetGroup: null };
}

/**
 * Atomically move one or more non-browser apps into an existing group or back to the shared pool.
 * Handles double `.exe` normalization and rejects no-op moves.
 */
export function applyMoveAppsToGroup(policy, { apps, groupId }) {
  const rawList = Array.isArray(apps) ? apps : apps ? [apps] : [];
  const moving = new Set(rawList.map(normalizeProcessName).filter(Boolean));
  const cleanApps = [...moving];
  if (!cleanApps.length) return { ok: false, error: '请至少指定一个有效进程名' };
  const badBrowser = cleanApps.find((a) => RECOGNIZED_BROWSERS.has(a));
  if (badBrowser) return { ok: false, error: `浏览器 ${badBrowser} 由域名规则守护，不能移入应用组` };

  const target = String(groupId || '').trim();
  const toShared = target === 'legacy' || target === 'shared' || target === '';
  const destGroup = toShared ? null : policy.appGroups.find((g) => g.id === target);
  if (!toShared && !destGroup) {
    return { ok: false, error: `未找到应用组 ${target}` };
  }

  const fromGroups = {};
  let changed = false;
  for (const g of policy.appGroups) {
    if (destGroup && g.id === destGroup.id) continue;
    const removed = [];
    const remaining = [];
    for (const app of g.apps) {
      if (moving.has(normalizeProcessName(app))) removed.push(app);
      else remaining.push(app);
    }
    if (removed.length) {
      fromGroups[g.id] = removed;
      g.apps = remaining;
      changed = true;
    }
  }
  if (destGroup) {
    const beforeAllowed = policy.allowed.length;
    policy.allowed = policy.allowed.filter((a) => !moving.has(normalizeProcessName(a)));
    if (policy.allowed.length !== beforeAllowed) changed = true;
    const existing = new Set(destGroup.apps.map(normalizeProcessName));
    for (const app of cleanApps) {
      if (!existing.has(app)) {
        destGroup.apps.push(app);
        // Match subsequent lookups even when stripping a second .exe suffix.
        existing.add(normalizeProcessName(app));
        changed = true;
      }
    }
  }
  if (!changed) {
    return { ok: false, error: `应用已在 ${toShared ? '共享池' : destGroup.label} 中，无需移动` };
  }
  return {
    ok: true,
    moved: cleanApps,
    fromGroups,
    toGroup: toShared ? 'shared' : destGroup.id,
    destLabel: toShared ? '共享额度池' : destGroup.label,
  };
}

/**
 * Update an appGroup's quota, time window, label, or deduplicated app list.
 */
export function applyGroupUpdate(policy, groupId, patch = {}) {
  const target = policy.appGroups.find((g) => g.id === groupId);
  const group = target && { ...target };
  if (!group) return { ok: false, error: `未找到应用组 ${groupId}` };

  if (patch.minutes !== undefined) {
    const m = Number(patch.minutes);
    if (!Number.isFinite(m) || m < 0 || m > 1440) {
      return { ok: false, error: '无效分钟数（0-1440）' };
    }
    group.minutes = Math.round(m);
  }
  if (typeof patch.start === 'string') {
    if (parseClockMinutes(patch.start) < 0) {
      return { ok: false, error: '无效开始时间（需 HH:mm）' };
    }
    group.start = patch.start.trim();
  }
  if (typeof patch.end === 'string') {
    if (parseClockMinutes(patch.end) < 0) {
      return { ok: false, error: '无效结束时间（需 HH:mm）' };
    }
    group.end = patch.end.trim();
  }
  if (typeof patch.label === 'string' && patch.label.trim()) {
    group.label = patch.label.trim().slice(0, 40);
  }
  if (Array.isArray(patch.apps)) {
    const cleanApps = Array.from(
      new Set(patch.apps.map((a) => normalizeProcessName(a)).filter(Boolean)),
    );
    group.apps = cleanApps;
    if (cleanApps.length > 0) {
      const claimed = new Set(cleanApps);
      for (const other of policy.appGroups) {
        if (other.id === groupId) continue;
        other.apps = (other.apps || []).filter((a) => !claimed.has(normalizeProcessName(a)));
      }
    }
  }
  Object.assign(target, group);
  return { ok: true, group: target };
}

/**
 * Update curfew configuration fields with strict HH:mm validation.
 */
export function applyCurfewUpdate(policy, patch = {}) {
  const nextCurfew = { ...(policy.curfew || {}) };
  if (patch.enabled !== undefined) {
    nextCurfew.enabled = Boolean(patch.enabled);
  }
  for (const field of ['weekdayStart', 'weekendStart', 'end']) {
    if (patch[field] !== undefined) {
      if (typeof patch[field] !== 'string' || parseClockMinutes(patch[field]) < 0) {
        return { ok: false, error: `无效的宵禁时间 ${field}（需 HH:mm）` };
      }
      nextCurfew[field] = patch[field].trim();
    }
  }
  policy.curfew = nextCurfew;
  return { ok: true, curfew: nextCurfew };
}

/**
 * Normalize and replace the policy's daily study tasks list.
 */
export function applyTasksUpdate(policy, tasks) {
  const clean = normalizeTasks(tasks);
  policy.tasks = clean;
  return { ok: true, tasks: clean };
}
