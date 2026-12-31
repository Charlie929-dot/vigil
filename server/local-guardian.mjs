import { LEGACY_GOAL_ACTIONS } from './assistant-catalog.mjs';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { guardianRules } from './guardian-rules.mjs';
import { createCompanions } from './companion.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeMatch } from './relay.mjs';
import { verifyPolicyEnvelope } from './crypto.mjs';
import {
  domainMatches,
  guardianEligible,
  guardianEligibleDomain,
  guardianRequestableApp,
  guardianRequestableDomain,
  isValidDomainHost,
  isValidGrantApp,
  listGuardianTargets,
  normalizeGuardianDomain,
  normalizeProcessName,
} from './policy.mjs';
import {
  GUARDIAN_DAILY_UNLIMITED,
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
} from './limits.js';

const idPattern = /^[a-zA-Z0-9_-]{4,80}$/;
const validText = s => typeof s === 'string' && s.trim() && [...s].length <= 200;
const tempMinutes = n => Number.isInteger(n) && n >= GUARDIAN_TEMP_MIN_MINUTES && n <= GUARDIAN_TEMP_MAX_MINUTES;
function check(condition, message = '申请格式无效', statusCode = 400, code, extra) {
  if (!condition) throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
}

export function localGuardian(store, dataDir, host, todayIsoDate, issue, issueQuit) {
  const file = path.join(dataDir, 'guardian.json');
  const state = store.state;
  if (!fs.existsSync(file) && !state.guardianEnabled) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.enabled === false) {
    store.clearGoalExpectationCredentials?.();
    state.guardianEnabled = false;
    store.save();
    return null;
  }
  check(host === '127.0.0.1' && config.enabled === true &&
    store.getActiveAuthority().canServerSign &&
    (!config.companionToken || (typeof config.companionToken === 'string' && config.companionToken.length >= 32)),
    '需要有效本机配置和本机签名权');
  if (config.companionToken) {
    check(!timingSafeMatch(config.companionToken, state.adminToken) &&
      !store.authenticateDevice(config.companionToken), 'Companion 必须使用独立凭证');
  }
  if (!state.guardianEnabled) {
    // Retire old spendable grants at the trust boundary, retaining emergency escrow.
    const emergency = state.emergency;
    const emergencyDecisionToken = state.emergencyDecisionToken;
    store.issueServerRevoke('all');
    state.emergency = emergency;
    state.emergencyDecisionToken = emergencyDecisionToken;
  }
  state.guardianEnabled = true;
  const ledger = state.guardianRequests ??= [];
  for (const row of ledger) {
    row.key ??= randomUUID();
    if (row.decision === 'pending') {
      Object.assign(row, { decision: 'denied', error: true, reason: '审批中断，请重新申请', decidedAt: Date.now() });
      delete row.text;
    }
  }
  store.save();

  // Temporary grants are governed by the paired external assistant rather than a user-edited daily quota.
  const dailyUnlimited = () => true;
  const dailyRemaining = () => GUARDIAN_TEMP_MAX_MINUTES;

  function context(target, day, kind = 'app', historyOwner = '', assistant = false) {
    store.ensureTodayRollover();
    const { usage } = state;
    const authority = store.getActiveAuthority();
    const { ok, policy } = verifyPolicyEnvelope(authority.publicKeyPem, state.signedPolicy);
    check(usage.date === day && todayIsoDate() === day && ok && authority.canServerSign, '日期或签名状态异常');
    let groups = [];
    let activeOnDevices = 0;
    if (kind === 'domain') {
      check(assistant
        ? guardianRequestableDomain(policy, target)
        : guardianEligibleDomain(policy, target),
      assistant ? '请提供有效的网站域名（不含本机或助手自身域名）' : '仅可申请规则内受限网站');
      activeOnDevices = Object.values(state.devices).filter(d =>
        Date.now() - d.lastSeenAt < 60000 && d.activeUrl && domainMatches(d.activeUrl, target)).length;
    } else {
      const matches = a => normalizeProcessName(a) === target;
      groups = policy.appGroups.filter(g => g.apps.some(matches));
      check(assistant
        ? guardianRequestableApp(target)
        : guardianEligible(policy, target),
      assistant ? '浏览器或系统保护进程不可申请临时放行' : '仅可申请规则内受限应用');
      activeOnDevices = Object.values(state.devices).filter(d =>
        Date.now() - d.lastSeenAt < 60000 && matches(d.activeProcess)).length;
    }
    return {
      remaining: dailyRemaining(),
      unlimited: dailyUnlimited(),
      maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
      dailyLimit: policy.dailyLimitMinutes, curfew: policy.curfew, localTime: new Date().toTimeString().slice(0, 5),
      activeOnDevices,
      groups: groups.map(g => ({ limit: g.minutes, used: usage.groupUsed[g.id] || 0, start: g.start, end: g.end })),
      blockedAttempts: usage.blockedAttemptsToday, legacyUsed: usage.legacyUsedMinutes,
      history: ledger.filter(r => r.owner === historyOwner && r.decision && r.decision !== 'pending').slice(-6).map(({ app, kind: rowKind, decision, minutes, day }) => ({
        ...(rowKind === 'domain' ? { domain: app } : { app }),
        decision, minutes, day,
      })),
    };
  }

  function listTargets() {
    store.ensureTodayRollover();
    const authority = store.getActiveAuthority();
    const { ok, policy } = verifyPolicyEnvelope(authority.publicKeyPem, state.signedPolicy);
    check(ok && authority.canServerSign, '日期或签名状态异常');
    return {
      ...listGuardianTargets(policy),
      dailyMinutes: GUARDIAN_DAILY_UNLIMITED,
      remaining: dailyRemaining(),
      unlimited: dailyUnlimited(),
      minMinutes: GUARDIAN_TEMP_MIN_MINUTES,
      maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
    };
  }

  const background = config.backgroundService === true;
  let closing = false;
  let sample;
  function heartbeat(device, body) {
    const now = Date.now();
    const seconds = body.usageSeconds;
    const valid = body.desktopWatcherReady === true && seconds?.date === todayIsoDate() &&
      Number.isSafeInteger(seconds.legacySeconds) && seconds.legacySeconds >= 0 && seconds.legacySeconds <= 86400 &&
      seconds.groupSeconds && typeof seconds.groupSeconds === 'object' &&
      Number.isSafeInteger(body.sampleEpoch) && Math.abs(now - body.sampleEpoch * 1000) <= 15000 &&
      body.policyDigest === state.signedPolicy.digest;
    const wasFresh = Boolean(fresh());
    if (!valid) {
      sample = undefined;
      if (background && wasFresh) companions.notifyOverview?.();
      return;
    }
    // Observed foreground time is informational only. Never turn it into credit.
    if (Array.isArray(body.tempUsage)) {
      for (const event of body.tempUsage.slice(0, 64)) {
        if (!event || !Number.isInteger(event.seconds) || event.seconds < 1 ||
            !/^[a-f0-9]{24}$/.test(String(event.session))) continue;
        const r = ledger.find(item => item.grantId && item.grantId === event.id);
        if (!r || r.grantUntil + 60000 < now || event.seconds > r.minutes * 60) continue;
        const key = device.id + ':' + event.session;
        const totals = r.observations ??= {};
        if (!(key in totals) && Object.keys(totals).length >= 64) continue;
        totals[key] = Math.max(totals[key] || 0, event.seconds);
        r.observedSeconds = Math.min(r.minutes * 60, Object.values(totals).reduce((a,b)=>a+b,0));
      }
    }
    if (!background) return;
    sample = { device, day: seconds.date, at: now, tick: performance.now(), digest: body.policyDigest };
    if (!wasFresh) companions.notifyOverview?.();
  }
  function fresh() {
    if (!background) return true;
    const age = Date.now() - sample?.at;
    return sample && sample.day === todayIsoDate() && age >= 0 && age <= 30000 && performance.now() - sample.tick <= 30000 &&
      state.devices[sample.device.id] === sample.device && sample.digest === state.signedPolicy.digest;
  }
  // Only a caller already authorized for this exact ledger row may wait on it.
  const waiters = new Map();
  function notify(row) {
    if (!closing) companions.notifyOverview?.();
    for (const done of waiters.get(row) || []) done();
  }
  function waitForDecision(row, ms) {
    const listeners = waiters.get(row) || new Set();
    check(listeners.size < 4, '该申请已有查询等待中', 429, 'RATE_LIMITED', { retryAfterMs: 2000 });
    waiters.set(row, listeners);
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        listeners.delete(done);
        if (!listeners.size) waiters.delete(row);
        resolve();
      }
      listeners.add(done);
    });
  }
  function freeze() {
    closing = true;
    for (const r of ledger) {
      if (r.decision !== 'pending') continue;
      Object.assign(r, { decision: 'denied', error: true, minutes: 0, reason: '服务已停止，未签发' });
      r.decidedAt = Date.now();
      notify(r);
      delete r.text;
    }
    store.save();
  }
  const rules = guardianRules(store, () => companions.enabled);
  const quitTickets = new Map();
  function pruneQuitTickets() {
    const now = Date.now();
    for (const row of quitTickets.values()) {
      if (row.status === 'pending' && row.expires <= now) row.status = 'expired';
    }
    if (quitTickets.size > 32) {
      const oldest = quitTickets.keys().next().value;
      if (oldest) quitTickets.delete(oldest);
    }
  }
  function canAccessQuitTicket(ticket, owner) {
    if (!ticket) return false;
    if (ticket.owner === owner) return true;
    // Device-originated quit requests are visible to paired external assistants (not to other devices).
    return !state.devices[owner] && Boolean(state.devices[ticket.owner]);
  }
  function listQuitTickets(owner) {
    pruneQuitTickets();
    return [...quitTickets.values()].filter((ticket) => canAccessQuitTicket(ticket, owner)).reverse();
  }
  const companions = createCompanions(store, config, request, rules.prune);
  store.onEmergencyChange = () => companions.notifyEmergency();

  async function request(input, owner, authorized = () => true) {
    check(!closing, '服务停止中', 503);
    check(input && typeof input === 'object');
    const { action, id, reason } = input;
    if (LEGACY_GOAL_ACTIONS.includes(action)) {
      check(false, '旧目标接口已移除，请使用 vigil_list_goals', 400);
    }
    if (['rules', 'propose_rules', 'approve_rules', 'dismiss_rules'].includes(action)) {
      check(authorized(), '凭证已撤销', 401);
      const out = await rules.request(input, state.devices[owner] ? undefined : owner);
      if (action !== 'rules') companions.notifyOverview?.();
      if (action === 'rules' && out && typeof out === 'object') {
        return { ...out, quitRequests: listQuitTickets(owner) };
      }
      return out;
    }
    if (action === 'quit_requests') {
      check(authorized(), '凭证已撤销', 401);
      return { quitRequests: listQuitTickets(owner) };
    }
    if (action === 'status') {
      check(authorized(), '凭证已撤销', 401);
      store.ensureTodayRollover();
      const now = Date.now();
      const canSee = (r) => r.owner === owner || Boolean(state.devices[r.owner]);
      const activeGrants = ledger
        .filter((r) => Boolean(r.grantId) && !r.revokedAt && Number(r.grantUntil || 0) > now && canSee(r))
        .map((r) => ({
          id: r.id,
          grantId: r.grantId,
          kind: r.kind === 'domain' ? 'domain' : 'app',
          target: r.app,
          minutes: r.minutes,
          expiresAt: r.grantUntil,
          remainingMinutes: Math.max(1, Math.ceil((r.grantUntil - now) / 60_000)),
          reason: r.reason || '',
        }))
        .reverse();
      const pendingRequests = ledger
        .filter((r) => !r.grantId && canSee(r) && (
          r.decision === 'pending' ||
          (['denied', 'need_info'].includes(r.decision) && Number(r.confirmExpiresAt || 0) > now)
        ))
        .map((r) => ({
          id: r.id,
          kind: r.kind === 'domain' ? 'domain' : 'app',
          target: r.app,
          minutes: r.requested,
          decision: r.decision,
          canConfirm: !r.grantId && ['denied', 'need_info'].includes(r.decision) && Number(r.confirmExpiresAt || 0) > now,
          confirmExpiresAt: r.confirmExpiresAt || r.expires || 0,
          createdAt: r.createdAt ?? (r.expires ? r.expires - 300000 : now),
          reason: r.text || r.reason || '',
          source: state.devices[r.owner] ? 'device' : 'assistant',
        }))
        .reverse();
      const pendingQuits = listQuitTickets(owner)
        .filter((t) => t.status === 'pending' && Number(t.expires || 0) > now)
        .map((t) => ({
          id: t.id,
          reason: t.reason || '',
          expiresAt: t.expires,
          source: state.devices[t.owner] ? 'device' : 'assistant',
        }));
      return { activeGrants, pendingRequests, pendingQuits };
    }
    if (action === 'request_quit') {
      check(authorized(), '凭证已撤销', 401);
      check(typeof issueQuit === 'function', '当前不支持签发退出令', 403);
      check(validText(reason), '退出理由需为 1–200 字');
      store.ensureTodayRollover();
      const authority = store.getActiveAuthority();
      const { ok, policy } = verifyPolicyEnvelope(authority.publicKeyPem, state.signedPolicy);
      check(ok && authority.canServerSign, '签名状态异常');
      const report = {
        localTime: new Date().toTimeString().slice(0, 5),
        curfew: policy.curfew,
        blockedAttemptsToday: state.usage?.blockedAttemptsToday || 0,
        legacyUsedMinutes: state.usage?.legacyUsedMinutes || 0,
        recentHistory: ledger.filter((r) => r.owner === owner && r.decision && r.decision !== 'pending').slice(-5).map((r) => ({
          ...(r.kind === 'domain' ? { domain: r.app } : { app: r.app }),
          decision: r.decision,
          minutes: r.minutes,
          day: r.day,
        })),
      };
      const assessment = { recommendation: 'deny', minutes: 0, reason: '等待外部助手确认退出' };
      pruneQuitTickets();
      const now = Date.now();
      const ticketId = typeof id === 'string' && idPattern.test(id) ? id : randomUUID();
      const from = state.devices[owner] ? 'device' : 'agent';
      const ticket = {
        id: ticketId,
        from,
        owner,
        reason: reason.trim(),
        assessment,
        report,
        status: 'pending',
        createdAt: now,
        expires: now + 15 * 60_000,
      };
      quitTickets.set(ticket.id, ticket);
      store.appendAudit(
        'emergency',
        '退出申请等待外部助手确认',
        `${ticket.reason.slice(0, 60)} → ${assessment.reason.slice(0, 60)}`,
      );
      store.save();
      return {
        action: 'request_quit',
        id: ticket.id,
        status: 'pending',
        decision: 'denied',
        minutes: 0,
        reason: assessment.reason,
        canConfirm: true,
        confirmExpiresAt: ticket.expires,
        report,
      };
    }
    if (action === 'confirm' || action === 'approve_quit') {
      check(authorized(), '凭证已撤销', 401);
      check(!state.devices[owner], '仅外部助手可确认执行', 403);
      pruneQuitTickets();
      const targetId = typeof input.id === 'string' ? input.id.trim() : '';
      // 1) Check quit tickets first (by explicit id, or latest pending quit ticket for approve_quit)
      const quitTicket = targetId
        ? quitTickets.get(targetId)
        : (action === 'approve_quit' ? listQuitTickets(owner).find((t) => t.status === 'pending') : null);
      if (quitTicket) {
        check(canAccessQuitTicket(quitTicket, owner), '无权处理该退出申请', 403);
        check(quitTicket.status === 'pending' && quitTicket.expires > Date.now(), '退出申请已处理或已过期', 409);
        check(typeof issueQuit === 'function', '当前不支持签发退出令', 403);
        const mins = Number.isInteger(input.minutes) ? Math.max(1, Math.min(30, input.minutes)) : 10;
        const issued = issueQuit(mins);
        check(issued?.ok, issued?.error || '退出令签发失败', 500);
        quitTicket.status = 'approved';
        quitTicket.decidedAt = Date.now();
        quitTicket.decidedBy = state.companionPeers?.find((p) => p.id === owner)?.name || '外部家长';
        quitTicket.agentReason = validText(reason) ? reason.trim() : '外部数字家长确认执行退出';
        quitTicket.expiresAt = issued.expiresAt;
        return {
          action: 'confirm',
          kind: 'quit',
          id: quitTicket.id,
          status: 'approved',
          decision: 'approved',
          minutes: mins,
          reason: quitTicket.agentReason,
          token: issued.token,
          expiresAt: issued.expiresAt,
        };
      }
      // 2) Otherwise check app/domain ledger entries (parent overrides teacher's denial/need_info)
      check(Boolean(targetId), '请提供要确认执行的申请编号 id');
      const entry = ledger.find((r) => r.id === targetId && (r.owner === owner || Boolean(state.devices[r.owner])));
      check(Boolean(entry), '未找到对应的申请记录', 404);
      check(entry.decision !== 'pending', '该申请仍在内部评估中，请稍后查询', 409);
      check(!entry.grantId && ['denied', 'need_info'].includes(entry.decision), '该申请已批准执行，无需重复确认', 409);
      check((entry.confirmExpiresAt || entry.expires || 0) > Date.now(), '该申请的确认窗口已过期，请重新发起', 409);
      check(fresh() && entry.digest === state.signedPolicy.digest && entry.day === todayIsoDate() &&
        !entry.error && entry.confirmExpiresAt > Date.now(), '申请已失效，请同步后重新申请', 409);
      const finalMins = Number.isInteger(input.minutes)
        ? Math.max(GUARDIAN_TEMP_MIN_MINUTES, Math.min(GUARDIAN_TEMP_MAX_MINUTES, input.minutes))
        : Math.max(GUARDIAN_TEMP_MIN_MINUTES, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Number(entry.requested || 15)));
      const rowKind = entry.kind === 'domain' ? 'domain' : 'app';
      const report = context(entry.app, entry.day, rowKind, entry.owner, !state.devices[entry.owner]);
      check(finalMins <= entry.requested, '超过申请时长', 409);
      const issued = issue(
        entry.app,
        finalMins,
        (grantId, grantUntil) => {
          Object.assign(entry, { grantId, grantUntil, issuedAt: Date.now() });
        },
        rowKind,
      );
      check(issued?.ok, issued?.error || '放行令签发失败', 500);
      entry.decision = 'approved';
      entry.minutes = finalMins;
      entry.error = false;
      entry.decidedAt = Date.now();
      entry.overriddenByParent = true;
      entry.reason = validText(reason) ? `家长确认放行：${reason.trim()}` : '外部数字家长已确认放行';
      delete entry.text;
      store.save();
      notify(entry);
      return {
        action: 'confirm',
        kind: rowKind,
        id: entry.id,
        ...(rowKind === 'domain' ? { domain: entry.app } : { app: entry.app }),
        decision: 'approved',
        minutes: finalMins,
        reason: entry.reason,
        grantId: entry.grantId,
        grantUntil: entry.grantUntil,
      };
    }
    if (action === 'revoke_grant') {
      check(authorized(), '凭证已撤销', 401);
      check(!state.devices[owner], '仅限外部数字家长收回临时放行', 403);
      const targetId = typeof id === 'string' ? id.trim() : '';
      check(Boolean(targetId), '请提供要收回的申请编号或放行令编号 id');
      const canRevoke = (r) => r.owner === owner || Boolean(state.devices[r.owner]);
      const entry =
        ledger.find((r) => r.grantId === targetId && canRevoke(r)) ||
        ledger.find((r) => r.id === targetId && r.owner === owner) ||
        ledger.find((r) => r.id === targetId && Boolean(state.devices[r.owner]));
      check(Boolean(entry), '未找到对应的临时放行记录', 404);
      const now = Date.now();
      check(Boolean(entry.grantId) && !entry.revokedAt && (entry.grantUntil || 0) > now, '该临时放行未生效、已过期或已收回', 409);
      const revoked = store.issueServerRevoke(`id:${entry.grantId}`);
      check(revoked?.ok, revoked?.error || '收回临时放行失败', 500);
      const revokeReason = validText(reason) ? reason.trim() : '外部数字家长已提前收回临时放行';
      entry.revokedAt = now;
      entry.revokeReason = revokeReason;
      entry.reason = revokeReason;
      store.save();
      notify(entry);
      const rowKind = entry.kind === 'domain' ? 'domain' : 'app';
      return {
        action: 'revoke_grant',
        kind: rowKind,
        id: entry.id,
        grantId: entry.grantId,
        ...(rowKind === 'domain' ? { domain: entry.app } : { app: entry.app }),
        revoked: true,
        revokedAt: entry.revokedAt,
        reason: revokeReason,
      };
    }
    if (action === 'dismiss_quit') {
      check(authorized(), '凭证已撤销', 401);
      pruneQuitTickets();
      const ticket = input.id
        ? quitTickets.get(String(input.id))
        : listQuitTickets(owner).find((t) => t.status === 'pending');
      check(Boolean(ticket), '没有待确认的退出申请或申请已过期', 409);
      check(canAccessQuitTicket(ticket, owner), '无权处理该退出申请', 403);
      check(ticket.status === 'pending', '没有待确认的退出申请或申请已过期', 409);
      const fromDevice = Boolean(state.devices[owner]);
      ticket.status = fromDevice ? 'withdrawn' : 'rejected';
      ticket.decidedAt = Date.now();
      ticket.agentReason = validText(reason) ? reason.trim() : (fromDevice ? '用户已撤回' : '外部数字家长认可劝阻，拒绝退出');
      store.appendAudit('emergency', fromDevice ? '用户撤回托盘退出申请' : '外部数字家长拒绝托盘退出申请', ticket.agentReason);
      store.save();
      return {
        action: 'dismiss_quit',
        status: ticket.status,
        decision: ticket.status === 'rejected' ? 'denied' : 'withdrawn',
        id: ticket.id,
        reason: ticket.agentReason,
      };
    }
    check(['targets', 'submit', 'supplement', 'query'].includes(action));
    if (action === 'targets') {
      check(authorized(), '凭证已撤销', 401);
      return listTargets();
    }
    check(typeof id === 'string' && idPattern.test(id));
    let row = ledger.find(r => r.id === id && r.owner === owner);
    let queriedDeviceRow = false;
    if (!row && action === 'query' && !state.devices[owner]) {
      check(authorized(), '凭证已撤销', 401);
      // External paired parent can inspect device-originated requests (and their behavior report) before calling confirm.
      const deviceRow = ledger.find(r => r.id === id && Boolean(state.devices[r.owner]));
      if (deviceRow) {
        row = deviceRow;
        queriedDeviceRow = true;
      } else {
        pruneQuitTickets();
        const ticket = quitTickets.get(id);
        if (ticket && canAccessQuitTicket(ticket, owner)) {
          const confirmable = ticket.status === 'pending' && ticket.expires > Date.now();
          return {
            id: ticket.id,
            kind: 'quit',
            status: ticket.status,
            decision: ticket.status === 'approved' ? 'approved' : 'denied',
            minutes: 0,
            reason: ticket.assessment?.reason || ticket.reason,
            ...(confirmable ? { canConfirm: true, confirmExpiresAt: ticket.expires } : {}),
            ...(ticket.report ? { report: ticket.report } : {}),
          };
        }
      }
    }
    const result = () => {
      if (!authorized()) return { id, decision: 'denied', reason: '凭证已撤销', error: true, minutes: 0 };
      const confirmable = Boolean(
        !row.grantId &&
          ['denied', 'need_info'].includes(row.decision) &&
          row.confirmExpiresAt > Date.now(),
      );
      const rowKind = row.kind === 'domain' ? 'domain' : 'app';
      const report =
        row.report ||
        (queriedDeviceRow ? (() => { try { return context(row.app, row.day, rowKind, row.owner); } catch { return undefined; } })() : undefined);
      return { id, decision: row.decision, minutes: row.minutes, reason: row.reason,
        ...(queriedDeviceRow
          ? {
              kind: rowKind,
              ...(rowKind === 'domain' ? { domain: row.app } : { app: row.app }),
              requested: row.requested, reasonText: row.text,
              source: 'device',
            }
          : {}),
        ...(row.error ? { error: true } : {}),
        ...(row.grantId ? { grantId: row.grantId } : {}),
        ...(row.grantUntil ? { grantUntil: row.grantUntil } : {}),
        ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}),
        ...(confirmable ? { canConfirm: true, confirmExpiresAt: row.confirmExpiresAt || row.expires } : {}),
        ...(report ? { report } : {}),
        ...(row.decision === 'need_info' && !queriedDeviceRow ? { supplementUntil: row.expires,
          availableChars: Math.max(0, 199 - [...row.text].length) } : {}) };
    };
    if (action === 'query' || (row && action === 'submit')) {
      check(row, '申请不存在', 404);
      if (action === 'query' && input.waitMs !== undefined) {
        check(Number.isInteger(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 10000);
        if (input.waitMs && row.decision === 'pending') await waitForDecision(row, input.waitMs);
      }
      return result();
    }
    check(validText(reason), '理由需为 1–200 字');
    const now = Date.now();
    if (action === 'supplement') {
      check(fresh(), '请先恢复桌面执行器并等待用量同步', 409);
      check(row?.decision === 'need_info' && now < row.expires && !row.supplemented, '不能再次补充');
      check(validText(row.text + '\n' + reason), '累计理由不能超过 200 字');
      row.text += '\n' + reason;
      row.supplemented = true;
      row.question = row.reason;
      row.supplementedAt = now;
      delete row.decidedAt;
    } else {
      const hasApp = typeof input.app === 'string' && input.app.trim().length > 0;
      const hasDomain = typeof input.domain === 'string' && input.domain.trim().length > 0;
      check(action === 'submit' && hasApp !== hasDomain && tempMinutes(input.minutes));
      const day = todayIsoDate(now);
      const assistantOrigin = !state.devices[owner];
      let kind = 'app';
      let target = '';
      if (hasDomain) {
        kind = 'domain';
        target = normalizeGuardianDomain(input.domain);
        check(Boolean(target) && target.includes('.') && isValidDomainHost(target));
        context(target, day, 'domain', owner, assistantOrigin);
      } else {
        check(isValidGrantApp(input.app));
        target = normalizeProcessName(input.app);
        check(normalizeProcessName(target) === target);
        context(target, day, 'app', owner, assistantOrigin);
      }
      const active = r => r.decision === 'pending' ||
        (r.decision === 'need_info' && Math.max(r.expires, r.confirmExpiresAt || 0) > now);
      check(ledger.filter(active).length < 4, '待处理申请已达上限，请稍后重试', 429, 'QUEUE_FULL', { retryAfterMs: 10_000 });
      // Keep today's grants for quota accounting, including expired grants.
      while (ledger.length >= 200) {
        const index = ledger.findIndex(r => !active(r) && !(r.day === todayIsoDate(now) && r.minutes > 0));
        check(index >= 0, '申请记录已满', 429, 'QUEUE_FULL', { retryAfterMs: 30_000 });
        ledger.splice(index, 1);
      }
      row = { owner, id, key: randomUUID(), createdAt: now, app: target, ...(kind === 'domain' ? { kind: 'domain' } : {}), day,
        source: state.devices[owner] ? '设备' : state.companionPeers?.find(p => p.id === owner)?.name || '外部助手', requested: input.minutes, text: reason, expires: now + 300000,
        digest: state.signedPolicy.digest, minutes: 0 };
      ledger.push(row);
    }
    if (!fresh()) {
      Object.assign(row, { decision: 'need_info', decidedAt: now, reason: '桌面用量证据已过期，请打开执行器并同步后补充申请' });
      store.save();
      notify(row);
      return result();
    }
    row.report = context(row.app, row.day, row.kind === 'domain' ? 'domain' : 'app', row.owner, !state.devices[row.owner]);
    const isAssistant = !state.devices[row.owner];
    if (isAssistant) {
      const rowKind = row.kind === 'domain' ? 'domain' : 'app';
      const issued = issue(
        row.app,
        row.requested,
        (grantId, grantUntil) => {
          Object.assign(row, { grantId, grantUntil, issuedAt: Date.now() });
        },
        rowKind,
      );
      check(issued?.ok, issued?.error || '放行令签发失败', 500);
      Object.assign(row, {
        decision: 'approved',
        minutes: row.requested,
        error: false,
        decidedAt: now,
        reason: `外部助手直接放行：${String(row.text || '').trim()}`.slice(0, 200),
        confirmExpiresAt: 0,
      });
      delete row.text;
    } else {
      Object.assign(row, {
        decision: 'need_info',
        decidedAt: now,
        reason: '等待外部助手确认，确认前保持限制',
        confirmExpiresAt: row.confirmExpiresAt || now + 15 * 60_000,
      });
    }
    store.save();
    notify(row);
    return result();
  }
  return {
    request,
    overview(owner) {
      store.ensureTodayRollover();
      const history = ledger.map(r => ({
        key: r.key, source: r.owner === owner ? '本设备' :
          state.devices[r.owner] ? '其他设备' : '外部助手 · ' + (r.source || '旧记录'),
        createdAt: r.createdAt ?? r.expires - 300000, decidedAt: r.decidedAt,
        question: r.question, supplementedAt: r.supplementedAt,
        issuedAt: r.issuedAt, grantUntil: r.grantUntil, grantId: r.grantId, revokedAt: r.revokedAt, observedSeconds: r.observedSeconds,
        id: r.id, kind: r.kind ?? 'app', app: r.app, requested: r.requested, minutes: r.minutes, expires: r.expires,
        confirmExpiresAt: r.confirmExpiresAt,
        decision: r.decision, reason: r.reason, own: r.owner === owner, error: Boolean(r.error),
        availableChars: Math.max(0, 199 - [...(r.text || '')].length),
      })).reverse();
      return {
        ruleProposals: rules.overview(), rulePartners: rules.partners(), history,
        background, fresh: Boolean(fresh()),
        daily: GUARDIAN_DAILY_UNLIMITED, remaining: dailyRemaining(),
        unlimited: dailyUnlimited(), maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
      };
    },
    companions, background, heartbeat, freeze,
  };
}
