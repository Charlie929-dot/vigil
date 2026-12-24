const MAX_PAIR_IP_ENTRIES = 2000;

/**
 * Shared per-IP + global pairing failure limiter. `begin` reports whether the
 * caller is rate limited before reading the request body; failed attempts are
 * committed with `recordFailure`, successful pairings clear the IP history.
 */
export function createPairLimiter({
  trustProxy,
  pairWindowMs,
  pairMaxIpFailures,
  pairLockoutThreshold,
  pairGlobalWindowMax,
}) {
  const pairIpFailures = new Map();
  const pairGlobalFailures = [];
  let consecutivePairFailures = 0;

  function getClientIp(req) {
    if (trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.trim()) {
        // Rightmost entry is appended by the trusted reverse proxy (prevents client-spoofed leftmost IP)
        const hops = fwd.split(',').map((s) => s.trim()).filter(Boolean);
        if (hops.length > 0) return hops[hops.length - 1];
      }
    }
    return String(req.socket?.remoteAddress || 'unknown');
  }

  function prune(now) {
    if (pairIpFailures.size <= 500) return;
    for (const [ip, list] of pairIpFailures.entries()) {
      const fresh = list.filter((ts) => now - ts < pairWindowMs);
      if (fresh.length > 0) pairIpFailures.set(ip, fresh);
      else pairIpFailures.delete(ip);
    }
    while (pairIpFailures.size >= MAX_PAIR_IP_ENTRIES) {
      const oldestKey = pairIpFailures.keys().next().value;
      if (oldestKey === undefined) break;
      pairIpFailures.delete(oldestKey);
    }
  }

  function reset() {
    pairIpFailures.clear();
    pairGlobalFailures.length = 0;
    consecutivePairFailures = 0;
  }

  function begin(req, now = Date.now()) {
    prune(now);
    const clientIp = getClientIp(req);
    const ipHistory = (pairIpFailures.get(clientIp) || []).filter((ts) => now - ts < pairWindowMs);
    if (ipHistory.length > 0) pairIpFailures.set(clientIp, ipHistory);
    else pairIpFailures.delete(clientIp);

    while (pairGlobalFailures.length > 0 && now - pairGlobalFailures[0] >= pairWindowMs) {
      pairGlobalFailures.shift();
    }

    if (ipHistory.length >= pairMaxIpFailures) {
      const retryAfter = Math.max(1, Math.ceil((ipHistory[0] + pairWindowMs - now) / 1000));
      return {
        limited: true,
        status: 429,
        payload: { ok: false, error: '配对失败次数过多，请稍后再试', retryAfter },
        headers: { 'Retry-After': String(retryAfter) },
      };
    }
    if (pairGlobalFailures.length >= pairGlobalWindowMax) {
      const retryAfter = Math.max(1, Math.ceil((pairGlobalFailures[0] + pairWindowMs - now) / 1000));
      return {
        limited: true,
        status: 429,
        payload: { ok: false, error: '服务端配对请求过于频繁，请稍后再试', retryAfter },
        headers: { 'Retry-After': String(retryAfter) },
      };
    }
    return { limited: false, now, clientIp, ipHistory };
  }

  function recordFailure(attempt, now = Date.now()) {
    attempt.ipHistory.push(now);
    pairIpFailures.set(attempt.clientIp, attempt.ipHistory);
    pairGlobalFailures.push(now);
    consecutivePairFailures += 1;
    return {
      consecutivePairFailures,
      lockedOut: consecutivePairFailures >= pairLockoutThreshold,
    };
  }

  function recordSuccess(attempt) {
    pairIpFailures.delete(attempt.clientIp);
    consecutivePairFailures = 0;
  }

  return { begin, recordFailure, recordSuccess, reset, getClientIp };
}
