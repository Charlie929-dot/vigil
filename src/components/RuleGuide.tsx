import { GoalPopover } from './GoalPopover';
import { Pencil } from 'lucide-react';
﻿import { useState } from 'react';
import { preferences, copyBrowserText } from '../engine/tourFrame';
import { ruleCollabPrompt } from '../engine/exploration';
import type { PolicyConfig } from '../types';

const styles = [
  ['focus_study', '专注学习', '优先了解阅读、文档与学习网站的需求'],
  ['developer_focus', '开发者模式', '先了解开发工具、终端和技术资料的使用场景'],
  ['light_blacklist', '轻度黑名单', '优先确认少量需要限制的分心内容'],
  ['local_custom', '空白自定义', '先询问我希望如何安排放行和限制'],
];
export function RuleGuide({ config }: { config: PolicyConfig }) {
  const [style, choose] = useState(preferences.getItem('initial-rule-style') ?? '');
  const [extra, setExtra] = useState(''),
    [status, show] = useState('');
  const current = styles.find(([id]) => id === style);
  const prompt = [
    current
      ? '规则风格：' + current[1] + '。' + current[2] + '。风格只作参考，不要据此重置配置。'
      : '请先确认我偏好的规则风格。',
    extra.trim() && '我的补充需求：' + extra.trim(),
    ruleCollabPrompt,
    '以实际配置为依据，逐项询问尚未明确的分组、时段、额度和例外。偏好与现有规则冲突时先向我确认，保留无关规则。',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <details className="gt-pool" open={!config.appGroups.length}>
      <summary>{config.appGroups.length ? '请助手优化现有规则' : '让助手帮你配置应用管控'}</summary>
      <div className="gt-fields">
        <label>
          规则风格{' '}
          <select
            value={style}
            onChange={(e) => {
              choose(e.target.value);
              show('');
            }}
          >
            <option value="">请选择</option>
            {styles.map(([id, title]) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <textarea
          className="text-input"
          value={extra}
          maxLength={1500}
          placeholder="可选：想限制哪些，不想限制哪些？"
          onChange={(e) => {
            setExtra(e.target.value);
            show('');
          }}
        />
        <small>
          只切换提示词模板。助手需连接并获得规则权限才可读取规则与字段 schema，未授权时提供手动指导。助手可调整 schema
          列出的字段（含拦截页标题与提示文案）：在「助手自主调整」下校验通过即生效，在「需我确认」下仍需你在 VIGIL 核对提案。
        </small>
        <button
          className="btn btn-sm"
          onClick={() =>
            copyBrowserText(prompt).then(
              () => show('已复制'),
              () => show('复制失败，请检查剪贴板权限'),
            )
          }
        >
          复制助手配置提示词
        </button>
        {status}
      </div>
    </details>
  );
}
export function ModePreview({ config, apply }: { config: PolicyConfig; apply: () => void }) {
  const [open, set] = useState<HTMLElement>();
  const white = config.mode === 'whitelist';
  const shared = '白名单外共享每日 ' + config.dailyLimitMinutes + ' 分钟',
    blocked = '仅拦截指定应用';
  return (
    <div className="mode-preview">
      <button type="button" className="btn btn-sm" aria-haspopup="dialog" aria-expanded={!!open} onClick={e => set(open ? undefined : e.currentTarget)}>
        {white ? '共享额度模式' : '仅拦截指定应用'} · 切换
      </button>
      {open && (
        <GoalPopover anchor={open} title={white ? '白名单 → 黑名单' : '黑名单 → 白名单'} close={() => set(undefined)}>
          <p>未分组应用（无其他优先规则）</p>
          <p>当前为{white ? shared : blocked}，切换后{white ? blocked : shared}。</p>
          {config.appGroups.map((g) => (
            <p key={g.id}>
              {g.label} · {g.start}–{g.end} · 每日 {g.minutes} 分钟 · 不变
            </p>
          ))}
          <small>确认后需签名并应用才会生效。</small>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 12 }}>
          <button className="btn btn-sm" onClick={() => set(undefined)}>取消</button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => {
              set(undefined);
              apply();
            }}
          >
            确认切换
          </button>
          </div>
        </GoalPopover>
      )}
    </div>
  );
}
export function agentLabel(id: string, name: string) {
  let alias = '';
  try {
    alias = preferences.getItem('agent-alias:' + id)?.trim() ?? '';
  } catch {
    // The original name and ID remain available when local storage is disabled.
  }
  return alias && name && alias !== name ? alias + '（' + name + '）' : alias || name || id.slice(0, 8);
}

export function AgentAlias({ id, name }: { id: string; name: string }) {
  const key = 'agent-alias:' + id;
  const [alias, setAlias] = useState(() => {
    try {
      return preferences.getItem(key) ?? '';
    } catch {
      return '';
    }
  });
  const [draft, setDraft] = useState(alias);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const display = alias || name || '设置名称';
  const original = alias && name && alias !== name ? name : '';
  if (!editing) {
    return (
      <button
        type="button"
        className="agent-alias-trigger"
        title="点击设置本机备注"
        aria-label={`设置 ${display} 的本机备注`}
        onClick={() => {
          setDraft(alias);
          setError('');
          setEditing(true);
        }}
      >
        <strong>{display}</strong>
        {original && <small>（{original}）</small>}
        <Pencil size={11} aria-hidden="true" />
      </button>
    );
  }
  return (
    <form
      className="agent-alias-form"
      onSubmit={(e) => {
        e.preventDefault();
        const value = draft.trim();
        if (!name && !value) {
          setError('请填写名称');
          return;
        }
        try {
          preferences.setItem(key, value);
        } catch {
          setError('无法保存本机备注');
          return;
        }
        setError('');
        setAlias(value);
        setEditing(false);
      }}
    >
      <input
        className="text-input"
        aria-label="本机助手称呼"
        placeholder={name || '本机助手称呼'}
        value={draft}
        maxLength={60}
        required={!name}
        autoFocus
        onChange={(e) => { setDraft(e.target.value); setError(''); }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setEditing(false);
            setError('');
          }
        }}
      />
      <button type="submit" className="btn btn-primary btn-sm">保存</button>
      <button type="button" className="btn btn-sm" onClick={() => { setEditing(false); setError(''); }}>
        取消
      </button>
      {error && <small role="alert">{error}</small>}
    </form>
  );
}
