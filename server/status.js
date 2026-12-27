// The caller supplies the calendar day in its own configured time zone.
/** @param {{ date: string, minutes: number }[]} sessions */
export function computeFocusStats(sessions, today, phase = '', blockedAttemptsToday = 0) {
  const sessionDates = new Set();
  let todayFocusMinutes = 0;
  let todayRounds = 0;
  for (const session of sessions) {
    sessionDates.add(session.date);
    if (session.date === today) {
      todayFocusMinutes += session.minutes;
      todayRounds++;
    }
  }
  let streakDays = 0;
  const startOffset = sessionDates.has(today) ? 0 : 1;
  const baseDayMs = Date.parse(today + 'T00:00:00Z');
  for (let i = startOffset; Number.isFinite(baseDayMs) && i < 365; i++) {
    const iso = new Date(baseDayMs - i * 86_400_000).toISOString().slice(0, 10);
    if (sessionDates.has(iso)) streakDays++;
    else break;
  }

  const focusBonus = Math.min(22, Math.round(todayFocusMinutes * 0.3));
  const streakBonus = Math.min(8, streakDays);
  const penalty = phase === 'auto_released' ? 8 : 0;
  const trustScore = Math.max(25, Math.min(100, 70 + focusBonus + streakBonus - penalty));

  return {
    todayFocusMinutes,
    todayRounds,
    streakDays,
    trustScore,
    blockedAttemptsToday,
  };
}

// Only external assistants exist as an approval source. Local Guardian is the
// local service exposing those assistants; relay/mcp_inbox are transport modes.
/** @param {{ serverOnline?: boolean, agentOnline?: boolean }} [runtime] */
export function guardianStatus(brain, runtime, incompatible = false) {
  const available = !incompatible && runtime?.serverOnline !== false;
  const localGuardian = Boolean(brain?.localGuardian);
  const relayOnline = available && Boolean(brain?.relayOnline ?? runtime?.agentOnline);
  const mode = relayOnline ? 'relay'
    : brain?.mode && brain.mode !== 'unconfigured' ? brain.mode
    : 'unconfigured';
  const paOnline = available && relayOnline && !localGuardian;
  const online = available && (localGuardian || paOnline);
  const queued = available && !localGuardian && (mode === 'relay' || mode === 'mcp_inbox') && !relayOnline;
  const label = !available ? (incompatible ? '服务端需升级' : '服务端离线')
    : localGuardian ? '外部助手'
    : paOnline ? '外部助手在线'
    : queued ? '外部助手离线 · 排队中' : '待配置';
  return { mode, relayOnline, paOnline, online, queued, label };
}
