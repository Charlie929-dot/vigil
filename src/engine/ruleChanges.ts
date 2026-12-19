import type { AppGroup, PolicyConfig } from '../types';

// Compare editable fields only. Usage continues to accrue while the editor is open.
export function ruleChanges(base: PolicyConfig, next: PolicyConfig): string[] {
  const lines: string[] = [];
  function field(label: string, before: string | number, after: string | number) {
    if (before !== after) lines.push(`${label} · ${before} → ${after}`);
  }
  function list(label: string, before: string[], after: string[]) {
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
  list('允许网站', base.allowedDomains, next.allowedDomains);
  list('助手域名', base.assistantDomains ?? [], next.assistantDomains ?? []);
  list('暂缓网站', base.blockedDomains, next.blockedDomains);
  const schedule = (g: AppGroup) => `${g.start}–${g.end} / ${g.minutes} 分钟`;
  for (const g of base.appGroups) {
    if (!next.appGroups.some(n => n.id === g.id)) lines.push(`删除分组 · ${g.label}（${g.apps.join('、')}）`);
  }
  for (const g of next.appGroups) {
    const old = base.appGroups.find(b => b.id === g.id);
    if (!old) lines.push(`新建分组 · ${g.label}（${g.apps.join('、')}）· ${schedule(g)}`);
    else {
      field(g.label, schedule(old), schedule(g));
      list(g.label, old.apps, g.apps);
    }
  }
  return lines;
}
