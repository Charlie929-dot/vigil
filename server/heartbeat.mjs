import { MAX_DEVICE_PROCESS_LENGTH, MAX_DEVICE_URL_LENGTH } from './limits.js';

const forbidden = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
export const forbiddenUsageKey = key => forbidden.has(key);

export function deviceSample(device, body, now) {
  const fields = {};
  if (typeof body.policyDigest === 'string' && body.policyDigest) {
    fields.enforcedPolicyDigest = body.policyDigest.slice(0, 128);
  }
  if (typeof body.activeProcess === 'string') fields.activeProcess = body.activeProcess.slice(0, MAX_DEVICE_PROCESS_LENGTH);
  if (typeof body.activeUrl === 'string') fields.activeUrl = body.activeUrl.slice(0, MAX_DEVICE_URL_LENGTH);
  if (typeof body.extensionConnected === 'boolean') fields.extensionConnected = body.extensionConnected;
  if (typeof body.desktopWatcherReady === 'boolean') fields.desktopWatcherReady = body.desktopWatcherReady;
  const changed = Object.keys(fields).some(key => fields[key] !== device[key]);
  fields.lastSeenAt = now;
  fields.sampleEpoch = Number.isFinite(Number(body.sampleEpoch)) ? Math.floor(Number(body.sampleEpoch)) : Math.floor(now / 1000);
  return { fields, changed };
}

const validSeconds = value => Number.isSafeInteger(value) && value >= 0 && value <= 86400;

// Preserve the old object when a reconnect replays the same cumulative totals.
// Legacy clients send deltas, which must be committed on every accepted update.
export function heartbeatUsage(usage, policy, body) {
  let { graceUsedToday, legacyUsedMinutes, blockedAttemptsToday, groupUsed } = usage;
  function updateGroup(id, minutes, cumulative) {
    const present = Object.hasOwn(groupUsed, id);
    const previous = present ? Number(groupUsed[id]) || 0 : 0;
    const next = cumulative ? Math.max(previous, minutes) : previous + minutes;
    if (present && groupUsed[id] === next) return;
    if (groupUsed === usage.groupUsed) groupUsed = { ...groupUsed };
    groupUsed[id] = next;
  }
  const totals = body.usageSeconds;
  if (totals && totals.date === usage.date) {
    if (validSeconds(totals.graceUsedToday) && totals.graceUsedToday <= policy.gracePerDay) {
      graceUsedToday = Math.max(graceUsedToday, totals.graceUsedToday);
    }
    if (validSeconds(totals.legacySeconds)) {
      legacyUsedMinutes = Math.max(legacyUsedMinutes, totals.legacySeconds / 60);
    }
    for (const { id } of policy.appGroups) {
      if (forbidden.has(id) || !totals.groupSeconds || !Object.hasOwn(totals.groupSeconds, id)) continue;
      const seconds = totals.groupSeconds[id];
      if (validSeconds(seconds)) updateGroup(id, seconds / 60, true);
    }
  }
  const deltas = body.groupDeltaMinutes;
  if (deltas && typeof deltas === 'object' && !Array.isArray(deltas)) {
    const groups = new Set(policy.appGroups.map(group => group.id));
    for (const [id, value] of Object.entries(deltas)) {
      if (forbidden.has(id) || !groups.has(id)) continue;
      const minutes = Number(value);
      if (Number.isFinite(minutes) && minutes > 0 && minutes <= 1440) updateGroup(id, minutes, false);
    }
  }
  const legacy = Number(body.legacyDeltaMinutes || 0);
  if (Number.isFinite(legacy) && legacy > 0) legacyUsedMinutes += legacy;
  const blocked = Number(body.blockedDelta || 0);
  if (Number.isFinite(blocked) && blocked > 0) blockedAttemptsToday = (blockedAttemptsToday || 0) + blocked;
  if (groupUsed === usage.groupUsed && graceUsedToday === usage.graceUsedToday &&
      legacyUsedMinutes === usage.legacyUsedMinutes && blockedAttemptsToday === usage.blockedAttemptsToday) return usage;
  return { ...usage, graceUsedToday, legacyUsedMinutes, blockedAttemptsToday, groupUsed };
}
