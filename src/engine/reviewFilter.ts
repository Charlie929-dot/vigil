import type { AuditEntry } from '../types';

export type AuditCategory = 'focus' | 'shield' | 'rules' | 'access' | 'other';
export type AuditFilter = 'all' | Exclude<AuditCategory, 'other'>;

export const AUDIT_FILTER_OPTIONS: ReadonlyArray<{ id: AuditFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'focus', label: '专注' },
  { id: 'shield', label: '安全与恢复' },
  { id: 'rules', label: '规则与系统' },
  { id: 'access', label: '授权与应急' },
];

const FOCUS_RE = /专注|番茄|心流|计时|目标|完成.*轮/i;
const RULES_RE = /规则|宵禁|签名|导入|config\.txt|配置|提案|应用组|白名单|黑名单/i;
const SHIELD_RE = /拦截|篡改|密钥接续|安全|恢复密钥/i;
const ACCESS_RE = /授权|放行|应急|审批|宽限|许可/i;

export function classifyAuditEntry(entry: Partial<Pick<AuditEntry, 'kind' | 'title' | 'detail'>>): AuditCategory {
  if (entry.kind === 'focus') return 'focus';
  if (entry.kind === 'sign' || entry.kind === 'group_edit') return 'rules';
  if (entry.kind === 'grant' || entry.kind === 'emergency') return 'access';
  if (entry.kind === 'security' || entry.kind === 'tamper' || entry.kind === 'recovery') {
    return 'shield';
  }
  const text = `${entry.title || ''} ${entry.detail || ''}`;
  if (ACCESS_RE.test(text)) return 'access';
  if (FOCUS_RE.test(text)) return 'focus';
  if (RULES_RE.test(text)) return 'rules';
  if (SHIELD_RE.test(text)) return 'shield';
  return 'other';
}

export function filterAuditEntries(entries: readonly AuditEntry[], filter: AuditFilter): AuditEntry[] {
  if (filter === 'all') return [...entries];
  return entries.filter((entry) => classifyAuditEntry(entry) === filter);
}
