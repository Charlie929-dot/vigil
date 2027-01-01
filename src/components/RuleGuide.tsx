import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { GoalPopover } from './GoalPopover';
import { Check, ChevronRight, Pencil, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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
  useEffect(() => {
    if (status !== '已复制') return;
    const timer = window.setTimeout(() => show(''), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [status]);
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
    <details className="rule-disclosure" open={!config.appGroups.length}>
      <summary data-tool="command">
        <ChevronRight size={14} className="rule-disclosure-chevron" aria-hidden="true" />
        {config.appGroups.length ? '请助手优化现有规则' : '让助手帮你配置应用管控'}
      </summary>
      <div className="rule-disclosure-body">
        <label className="rule-disclosure-field">
          规则风格
          <select
            className="text-input"
            value={style}
            onChange={(e) => {
              choose(e.target.value);
              show('');
            }} data-tool="settings"
          >
            <option value="" data-tool="command">请选择</option>
            {styles.map(([id, title]) => (
              <option key={id} value={id} data-tool="command">
                {title}
              </option>
            ))}
          </select>
        </label>
        <textarea
          className="text-input"
          aria-label="补充需求"
          value={extra}
          maxLength={1500}
          placeholder="可选：想限制哪些，不想限制哪些？"
          onChange={(e) => {
            setExtra(e.target.value);
            show('');
          }} data-tool="settings"
        />
        <small>
          只切换提示词模板。助手需连接并获得规则权限才可读取规则与字段 schema，未授权时提供手动指导。助手可调整 schema
          列出的字段（含拦截页标题与提示文案）：在「助手自主调整」下校验通过即生效，在「需我确认」下仍需你在 VIGIL 核对提案。
        </small>
        <div className="rule-disclosure-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              copyBrowserText(prompt).then(
                () => show('已复制'),
                () => show('复制失败，请检查剪贴板权限'),
              )
            } data-tool="command"
          >
            {status === '已复制' ? <CopySuccess /> : '复制助手配置提示词'}
          </button>
          {status && status !== '已复制' && <small role="alert">{status}</small>}
        </div>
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
      <button type="button" className="btn btn-sm" aria-haspopup="dialog" aria-expanded={!!open} onClick={e => set(open ? undefined : e.currentTarget)} data-tool="command">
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
          <button className="btn btn-sm" onClick={() => set(undefined)} data-tool="command">取消</button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => {
              set(undefined);
              apply();
            }} data-tool="command"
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
  const readAlias = () => {
    try {
      return preferences.getItem(key)?.trim() ?? '';
    } catch {
      return '';
    }
  };
  const [alias, setAlias] = useState(readAlias);
  const [draft, setDraft] = useState(alias);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    setAlias(readAlias());
    setEditing(false);
    setError('');
  }, [key]);

  const display = alias || name || '设置名称';
  const original = alias && name && alias !== name ? name : '';

  const startEdit = () => {
    settledRef.current = false;
    setDraft(alias || name);
    setError('');
    setEditing(true);
  };

  const restoreFocus = () => {
    requestAnimationFrame(() => {
      triggerRef.current?.focus({ preventScroll: true });
    });
  };

  const finishRename = (commit: boolean, rawValue?: string, fromBlur = false) => {
    if (settledRef.current) return;
    if (!commit) {
      settledRef.current = true;
      setEditing(false);
      setError('');
      if (!fromBlur) restoreFocus();
      return;
    }
    const value = (rawValue ?? inputRef.current?.value ?? draft).trim();
    if (!name && !value) {
      if (fromBlur) {
        settledRef.current = true;
        setEditing(false);
        setError('');
        return;
      }
      setError('请填写名称');
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    const nextAlias = value === name ? '' : value;
    if (nextAlias !== alias) {
      try {
        preferences.setItem(key, nextAlias);
      } catch {
        setError('无法保存本机备注');
        return;
      }
      setAlias(nextAlias);
    }
    settledRef.current = true;
    setError('');
    setEditing(false);
    if (!fromBlur) restoreFocus();
  };

  if (!editing) {
    return (
      <span
        className="agent-alias"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'F2') {
            e.preventDefault();
            startEdit();
          }
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          className="agent-alias-trigger"
          title="点击重命名（本机备注）"
          aria-label={`设置 ${display} 的本机备注`}
          onClick={startEdit} data-tool="command"
        >
          <strong>{display}</strong>
          {original && <small>（{original}）</small>}
        </button>
        <button
          type="button"
          className="agent-alias-pencil"
          aria-label={`重命名 ${display}`}
          title="重命名"
          onClick={startEdit} data-tool="command"
        >
          <Pencil size={13} aria-hidden="true" />
        </button>
      </span>
    );
  }
  return (
    <div className="agent-alias-edit">
      <div className="agent-alias-rename-wrap">
        <input
          ref={inputRef}
          type="text"
          className="agent-alias-rename"
          aria-label="本机助手称呼"
          placeholder={name || '本机助手称呼'}
          value={draft}
          maxLength={60}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError('');
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.stopPropagation();
              e.preventDefault();
              finishRename(false);
            } else if (e.key === 'Enter') {
              e.stopPropagation();
              e.preventDefault();
              finishRename(true, e.currentTarget.value);
            }
          }}
          onBlur={(e) => finishRename(true, e.currentTarget.value, true)} data-tool="settings"
        />
        <button
          type="button"
          className="agent-alias-rename-btn is-save"
          aria-label="保存名称"
          title="保存 (Enter)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => finishRename(true)} data-tool="command"
        >
          <Check size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="agent-alias-rename-btn"
          aria-label="取消重命名"
          title="取消 (Esc)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => finishRename(false)} data-tool="command"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
