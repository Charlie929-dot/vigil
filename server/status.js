// The caller supplies the calendar day in its own configured time zone.
/** @param {{ date: string, minutes: number }[]} sessions */
export function computeFocusStats(sessions, today, phase = '', blockedAttemptsToday = 0) {
  const todaySessions = sessions.filter((s) => s.date === today);
  const todayFocusMinutes = todaySessions.reduce((acc, s) => acc + s.minutes, 0);
  const todayRounds = todaySessions.length;

  const sessionDates = new Set(sessions.map((s) => s.date));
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

// Match /api/chat: live relay first (unless preferLlm), then the selected mode. Dormant keys do not imply readiness.
/** @param {{serverOnline?: boolean, agentOnline?: boolean, llmConfigured?: boolean}} [runtime] */
export function guardianStatus(brain, runtime, incompatible = false) {
  const available = !incompatible && runtime?.serverOnline !== false;
  const configured = brain?.llmConfigured ?? runtime?.llmConfigured;
  const preferLlm = Boolean(brain?.preferLlm) && brain?.mode === 'llm' && configured !== false;
  const relayOnline = available && !preferLlm && Boolean(brain?.relayOnline ?? runtime?.agentOnline);
  const mode = relayOnline ? 'relay'
    : brain?.mode && brain.mode !== 'unconfigured' ? brain.mode
    : brain?.webhookConfigured ? 'webhook' : configured ? 'llm' : 'unconfigured';
  const llmReady = available && mode === 'llm' && configured !== false;
  const external = mode === 'relay' || mode === 'mcp_inbox';
  const paOnline = available && (external ? relayOnline : mode === 'webhook' && brain?.webhookConfigured !== false);
  const online = llmReady || paOnline;
  const queued = available && external && !relayOnline;
  const label = !available ? (incompatible ? '服务端需升级' : '服务端离线')
    : llmReady ? '内置 LLM 就绪' : paOnline ? (mode === 'webhook' ? 'Webhook 已接入' : 'PA 在线')
    : queued ? 'PA 离线 · 排队中' : '待配置';
  return { mode, relayOnline, llmReady, paOnline, online, queued, label };
}
