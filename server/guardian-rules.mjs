import { randomUUID } from 'node:crypto';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { verifyPolicyEnvelope } from './crypto.mjs';
import { sanitizePolicyPatch } from './policy-patch.mjs';
import { editableRules, ruleChanges, ruleFieldSchema, ruleFields, ruleLists, ruleNumbers, ruleTextLimits } from './rule-changes.js';
import { isValidGrantApp, parseClockMinutes, RECOGNIZED_BROWSERS, PROTECTED_SYSTEM_PROCS } from './policy.mjs';

const text = v => typeof v === 'string' && v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v);
const clock = v => text(v) && /^\d{2}:\d{2}$/.test(v) && parseClockMinutes(v) >= 0;
const object = v => v && typeof v === 'object' && !Array.isArray(v);
function requireRule(ok, message, statusCode = 400, code, extra) {
  if (!ok) throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
}

function candidate(base, patch) {
  requireRule(object(patch) && Object.keys(patch).every(k => ruleFields.includes(k)), '包含不支持的规则字段');
  for (const k of ruleLists) {
    if (k in patch) requireRule(Array.isArray(patch[k]) && patch[k].every(text), k + ' 需要非空字符串列表');
  }
  if ('curfew' in patch) {
    requireRule(object(patch.curfew) && Object.entries(patch.curfew).every(([k, v]) =>
      k === 'enabled' ? typeof v === 'boolean' : ['weekdayStart', 'weekendStart', 'end'].includes(k) && clock(v)),
    '宵禁仅支持 enabled、weekdayStart、weekendStart、end');
  }
  if ('appGroups' in patch) {
    const ids = new Set();
    requireRule(Array.isArray(patch.appGroups), '请提供完整应用组列表', 400, 'INVALID_ARGUMENT', { field: 'patch.appGroups' });
    patch.appGroups.forEach((g, index) => {
      const prefix = `patch.appGroups[${index}]`;
      requireRule(object(g), '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: prefix });
      const unknownKey = Object.keys(g).find(k => !['id','label','start','end','minutes','color','apps'].includes(k));
      requireRule(!unknownKey, '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.${unknownKey}` });
      requireRule(text(g.id) && g.id === g.id.trim() && g.id.length <= 40 && !ids.has(g.id) && !(g.id in Object.prototype),
        '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.id` });
      requireRule(text(g.label) && g.label.length <= 40,
        '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.label` });
      requireRule(clock(g.start), '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.start`, expected: 'HH:mm' });
      requireRule(clock(g.end), '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.end`, expected: 'HH:mm' });
      requireRule(Number.isInteger(g.minutes), '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.minutes` });
      requireRule(g.color === undefined || (text(g.color) && /^#[\da-f]{6}$/i.test(g.color)),
        '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.color`, expected: '#rrggbb' });
      requireRule(Array.isArray(g.apps) && g.apps.every(a => text(a) && isValidGrantApp(a)),
        '请核对应用组的唯一编号、名称、进程、时段、配色和分钟数', 400, 'INVALID_ARGUMENT', { field: `${prefix}.apps` });
      ids.add(g.id);
    });
  }
  const next = sanitizePolicyPatch(base, patch);
  for (const k of ruleNumbers) {
    if (k in patch) requireRule(next[k] === patch[k], k + ' 需为范围内的整数');
  }
  for (const k of ruleLists) {
    if (k in patch) requireRule(next[k].length === patch[k].length, k + ' 含无效或重复条目');
  }
  for (const [k, max] of Object.entries(ruleTextLimits)) {
    if (k in patch) requireRule(text(patch[k]) && next[k] === patch[k] && [...patch[k]].length <= max,
      `${k} 需为 1–${max} 字的单行文本`);
  }
  if (patch.appGroups) requireRule(next.appGroups.every((g, i) =>
    g.apps.length === patch.appGroups[i].apps.length &&
    g.apps.every(a => !RECOGNIZED_BROWSERS.has(a) && !PROTECTED_SYSTEM_PROCS.has(a))),
  '请移除重复进程、浏览器或系统进程');
  return next;
}

export function peerRuleScope(peer) {
  if (!peer) return 'off';
  if (peer.ruleScope === 'auto' || peer.ruleScope === 'collab' || peer.ruleScope === 'off') {
    return peer.ruleScope;
  }
  // Fail closed on any tampered/unrecognized non-undefined ruleScope; only legacy peers
  // without ruleScope fall back to boolean `rules: true` → `'collab'` (never silently escalate).
  if (peer.ruleScope !== undefined) return 'off';
  return peer.rules === true ? 'collab' : 'off';
}

// Tickets live only for this Guardian process. A decision can reference a ticket but
// can never supply a replacement policy. A new permission grant cannot revive old tickets.
export function guardianRules(store, enabled) {
  const state = store.state;
  const tickets = new Map();
  const peers = () => enabled() ? (state.companionPeers || []).filter(p => peerRuleScope(p) !== 'off') : [];
  function prune() {
    const active = new Set(peers().map(p => p.id));
    for (const [id, row] of tickets) {
      if (!active.has(row.peerId)) tickets.delete(id);
      else if (row.status === 'pending') {
        if (row.expires <= Date.now()) row.status = 'expired';
        else if (state.signedPolicy?.digest !== row.baseDigest) row.status = 'stale';
      }
    }
  }
  function overview(peerId) {
    prune();
    const rows = [...tickets.values()].reverse();
    if (peerId) return rows.filter(r => r.peerId === peerId);
    // The device needs the net diff, never an editable copy of a pending patch.
    return rows.map(({ patch, ...summary }) => summary);
  }
  function request(input, peerId) {
    return store.withWriteLock(() => {
      store.ensureTodayRollover();
      const { action, id, baseDigest, patch, reason } = input;
      requireRule(action === 'propose_rules' || !('patch' in input), '核对提案时不能替换内容');
      const peer = peers().find(p => p.id === (peerId ?? input.peerId));
      requireRule(peer, '请在外部助手设置中开启规则权限', 403);
      const ruleScope = peerRuleScope(peer);
      const authority = store.getActiveAuthority();
      const base = verifyPolicyEnvelope(authority.publicKeyPem, state.signedPolicy);
      requireRule(state.guardianEnabled && authority.canServerSign && base.ok && state.revision === base.revision,
        '无法验证当前规则，请先同步', 409);
      const rows = overview(peer.id);
      if (action === 'rules') return { baseDigest: base.digest, revision: base.revision,
        rules: editableRules(base.policy), schema: ruleFieldSchema, ruleScope, autoApply: ruleScope === 'auto', proposals: rows };
      const from = peerId ? 'agent' : 'device';
      if (action === 'propose_rules') {
        requireRule(base.digest === baseDigest, '规则已有新版本，请同步后重新编辑', 409, 'CONFLICT_DIGEST', {
          retryable: true,
          field: 'baseDigest',
          currentDigest: base.digest,
          currentRevision: base.revision,
        });
        requireRule(!peerId || text(reason), '请说明修改目的');
        requireRule(reason === undefined || (text(reason) && [...reason].length <= 200), '理由需为 1–200 字');
        const next = candidate(base.policy, patch);
        const changes = ruleChanges(base.policy, next);
        requireRule(changes.length, '没有规则变更');
        if (from === 'agent' && ruleScope === 'auto') {
          store.resignPolicy(
            '助手自主调整规则 · ' + peer.name,
            '助手 ' + peer.id.slice(0, 8) + ' · 第 ' + (base.revision + 1) + ' 版 · ' + changes.join(' · ') +
              (reason ? ' · ' + reason.trim() : ''),
            'sign',
            next,
          );
          prune();
          return {
            id: randomUUID(), from, peerId: peer.id, name: peer.name, baseDigest,
            revision: base.revision, patch, changes, reason,
            status: 'applied', autoApplied: true, appliedRevision: state.revision, digest: state.signedPolicy.digest,
          };
        }
        const previous = rows.find(r => r.from === from && r.status === 'pending');
        if (previous && JSON.stringify(previous.patch) === JSON.stringify(patch) && previous.reason === reason)
          return previous;
        requireRule(!previous, '已有提案等待处理，请先撤回或完成', 409);
        if (tickets.size >= 32) {
          const finished = [...tickets.values()].find(r => r.status !== 'pending');
          requireRule(finished, '待处理提案过多', 429);
          tickets.delete(finished.id);
        }
        const row = { id: randomUUID(), from, peerId: peer.id, name: peer.name, baseDigest,
          revision: base.revision, patch, changes, reason, status: 'pending', expires: Date.now() + 1800000 };
        tickets.set(row.id, row);
        return row;
      }
      const row = rows.find(r => r.id === id);
      requireRule(row?.status === 'pending', '提案不存在、已处理或已失效，请刷新规则', 409);
      if (action === 'dismiss_rules') {
        row.status = row.from === from ? 'withdrawn' : 'rejected';
        return row;
      }
      requireRule(action === 'approve_rules' && row.from !== from, '提案只能由另一方确认', 403);
      requireRule(row.baseDigest === base.digest && row.expires > Date.now(),
        '提案已变更或过期', 409);
      const next = candidate(base.policy, row.patch);
      store.resignPolicy('规则协作 · ' + peer.name + (peerId ? ' 已同意' : ' 提出，本机已同意'),
        '助手 ' + peer.id.slice(0, 8) + ' · 第 ' + (base.revision + 1) + ' 版 · ' + row.changes.join(' · '), 'sign', next);
      Object.assign(row, { status: 'applied', appliedRevision: state.revision, digest: state.signedPolicy.digest });
      return row;
    });
  }
  const partners = () => peers().map(({ id, name }) => ({ id, name }));
  return { request, overview, partners, prune };
}
