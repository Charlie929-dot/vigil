export const ruleLists = ['allowed', 'blockedApps', 'patterns', 'allowedTitles', 'allowedDomains',
  'assistantDomains', 'blockedDomains', 'allowedFrameDomains'];
export const ruleNumbers = ['dailyLimitMinutes', 'graceMinutes', 'gracePerDay', 'warnSeconds', 'alertMinutes'];
export const ruleFields = [...ruleLists, ...ruleNumbers, 'mode', 'curfew', 'appGroups'];

// Never expose tasks, usage, credentials or unrelated snapshot fields to a companion.
/** @param {import('../src/types').PolicyConfig} policy */
export function editableRules(policy) {
  return Object.fromEntries(ruleFields.map(key => [key, key === 'appGroups'
    ? policy.appGroups.map(({ id, label, apps, start, end, minutes, color }) =>
        ({ id, label, apps, start, end, minutes, color }))
    : policy[key]]));
}

// Compare editable fields only. Usage continues to accrue while the editor is open.
/** @param {import('../src/types').PolicyConfig} base @param {import('../src/types').PolicyConfig} next @returns {string[]} */
export function ruleChanges(base, next) {
  const lines = [];
  function field(label, before, after) {
    if (before !== after) lines.push(`${label} · ${before} → ${after}`);
  }
  function list(label, before, after) {
    const removed = before.filter(v => !after.includes(v));
    const added = after.filter(v => !before.includes(v));
    if (removed.length) lines.push(`${label} · 移除 ${removed.join('、')}`);
    if (added.length) lines.push(`${label} · 加入 ${added.join('、')}`);
    if (!removed.length && !added.length && before.join('\0') !== after.join('\0')) {
      lines.push(`${label} · 调整顺序`);
    }
  }
  const mode = { whitelist: '共享额度', blacklist: '仅拦截指定应用' };
  field('应用模式', mode[base.mode], mode[next.mode]);
  field('共享额度（分钟）', base.dailyLimitMinutes, next.dailyLimitMinutes);
  field('夜间宵禁', base.curfew.enabled ? '开' : '关', next.curfew.enabled ? '开' : '关');
  field('工作日开始', base.curfew.weekdayStart, next.curfew.weekdayStart);
  field('周末开始', base.curfew.weekendStart, next.curfew.weekendStart);
  field('宵禁结束', base.curfew.end, next.curfew.end);
  list('不限时应用', base.allowed, next.allowed);
  list('受限应用', base.patterns, next.patterns);
  list('独立禁用应用', base.blockedApps ?? [], next.blockedApps ?? []);
  list('允许标题', base.allowedTitles, next.allowedTitles);
  list('允许嵌入网站', base.allowedFrameDomains, next.allowedFrameDomains);
  field('每次宽限（分钟）', base.graceMinutes, next.graceMinutes);
  field('每日宽限次数', base.gracePerDay, next.gracePerDay);
  field('提前预警（秒）', base.warnSeconds, next.warnSeconds);
  field('提醒间隔（分钟）', base.alertMinutes, next.alertMinutes);
  list('允许网站', base.allowedDomains, next.allowedDomains);
  list('助手域名', base.assistantDomains ?? [], next.assistantDomains ?? []);
  list('暂缓网站', base.blockedDomains, next.blockedDomains);
  const schedule = (g) => `${g.start}–${g.end} / ${g.minutes} 分钟`;
  for (const g of base.appGroups) {
    if (!next.appGroups.some(n => n.id === g.id)) lines.push(`删除分组 · ${g.label}（${g.apps.join('、')}）`);
  }
  for (const g of next.appGroups) {
    const old = base.appGroups.find(b => b.id === g.id);
    if (!old) lines.push(`新建分组 · ${g.label}（${g.apps.join('、')}）· ${schedule(g)}`);
    else {
      field('分组名称', old.label, g.label);
      field(g.label + ' 配色', old.color, g.color);
      field(g.label, schedule(old), schedule(g));
      list(g.label, old.apps, g.apps);
    }
  }
  const ids = base.appGroups.map(g => g.id);
  if (ids.length === next.appGroups.length && next.appGroups.every(g => ids.includes(g.id)) &&
      next.appGroups.some((g, i) => g.id !== ids[i])) lines.push('应用分组 · 调整顺序');
  return lines;
}
