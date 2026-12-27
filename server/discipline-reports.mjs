import { specificEmergencyTarget } from './policy.js';

const RETENTION_MS = 30 * 86400000;
const MAX_BATCH = 32;
const MAX_SAVED = 256;

export function recentReports(reports, now) {
  return (reports || []).filter(report => now - report.at < RETENTION_MS);
}

// Copy changed rows so a failed commit cannot shorten a prior receipt in memory.
export function mergeReports(previous, deviceId, reports, now) {
  const saved = recentReports(previous, now);
  const ack = [];
  const positions = new Map();
  for (const [index, row] of saved.entries()) {
    if (row.deviceId === deviceId && !positions.has(row.id)) positions.set(row.id, index);
  }
  for (const r of reports.slice(0, MAX_BATCH)) {
    if (!r || typeof r.id !== 'string' || !/^SELF-[a-f0-9-]{36}$/.test(r.id) ||
        !r.target || specificEmergencyTarget(r.target) !== r.target || !Number.isSafeInteger(r.at) ||
        !Number.isSafeInteger(r.until) || r.at > now || now - r.at >= RETENTION_MS ||
        r.until <= r.at || r.until > r.at + 900000) continue;
    const index = positions.get(r.id);
    if (index !== undefined) {
      const row = saved[index];
      if (row.target !== r.target || row.at !== r.at) continue;
      if (r.until < row.until) saved[index] = { ...row, until: r.until };
    } else {
      positions.set(r.id, saved.length);
      saved.push({ deviceId, id: r.id, target: r.target, at: r.at, until: r.until });
    }
    ack.push(r.id);
  }
  return { saved: saved.slice(-MAX_SAVED), ack };
}
