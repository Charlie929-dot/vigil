import { useEffect, useMemo, useRef, useState } from 'react';
import { PackageMinus, PackagePlus, Plus, ShieldAlert, SlidersHorizontal, X } from 'lucide-react';
import {
  applyAppChangeDecisions,
  buildGuardianChangeRequestText,
  findAppRuleReferences,
  isProtectedRestrictedApp,
  type AppChangeDecision,
  type NewGroupDraft,
} from '../engine/appChangeRules';
import { normalizeProcessName } from '../engine/policy';
import type { AppChangeEvent, PolicyConfig } from '../types';
import { modalFocus } from './modalFocus';

const GROUP_COLORS = ['#2B5B53', '#C85A32', '#3B6E9C', '#7D5BA6', '#B27C2A', '#B03A3A'];

export interface AppChangeModalProps {
  open: boolean;
  events: AppChangeEvent[];
  config: PolicyConfig;
  mode: 'direct' | 'proposal' | 'readonly';
  onClose: () => void;
  onDismissAll: () => Promise<void> | void;
  onApplyDirect: (nextPolicy: PolicyConfig, title: string, detail: string) => Promise<void>;
  onStageToRules: (nextPolicy: PolicyConfig) => void;
  onAskGuardian: (prefillText: string) => void;
}

export function AppChangeModal({
  open,
  events,
  config,
  mode,
  onClose,
  onDismissAll,
  onApplyDirect,
  onStageToRules,
  onAskGuardian,
}: AppChangeModalProps) {
  const [decisions, setDecisions] = useState<Record<string, AppChangeDecision>>({});
  const [newGroups, setNewGroups] = useState<NewGroupDraft[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newStart, setNewStart] = useState('19:00');
  const [newEnd, setNewEnd] = useState('22:30');
  const [newMinutes, setNewMinutes] = useState('30');
  const [newColor, setNewColor] = useState(GROUP_COLORS[0]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const installedEvents = useMemo(
    () => events.filter((e) => e.kind === 'installed'),
    [events],
  );
  const uninstalledEvents = useMemo(
    () => events.filter((e) => e.kind === 'uninstalled'),
    [events],
  );
  const referencedUninstalled = useMemo(
    () =>
      uninstalledEvents.filter(
        (e) => findAppRuleReferences(config, e.process).labels.length > 0,
      ),
    [uninstalledEvents, config],
  );
  const unreferencedUninstalled = useMemo(
    () =>
      uninstalledEvents.filter(
        (e) => findAppRuleReferences(config, e.process).labels.length === 0,
      ),
    [uninstalledEvents, config],
  );

  const configRef = useRef(config);
  configRef.current = config;
  const wasOpenRef = useRef(false);

  // Initialize sensible defaults on modal open, and merge newly arrived events
  // without wiping in-progress user edits when background snapshot polls update `config`.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    const latestConfig = configRef.current;
    if (justOpened) {
      setError('');
      setNewGroups([]);
      setCreatingGroup(false);
    }
    setDecisions((prev) => {
      const next: Record<string, AppChangeDecision> = justOpened ? {} : { ...prev };
      for (const ev of events) {
        const proc = normalizeProcessName(ev.process);
        if (!justOpened && Object.prototype.hasOwnProperty.call(next, proc)) continue;
        if (ev.kind === 'uninstalled') {
          const refs = findAppRuleReferences(latestConfig, proc);
          next[proc] = refs.labels.length > 0 ? 'cleanup' : 'keep';
        } else {
          next[proc] = 'ignore';
        }
      }
      return next;
    });
  }, [open, events]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || events.length === 0) return null;

  const hasSelectedChanges = Object.values(decisions).some(
    (d) => d && d !== 'ignore' && d !== 'keep',
  );

  const handleCreateGroup = () => {
    const label = newLabel.trim();
    if (!label) return;
    const tempId = `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const mins = Math.max(0, Math.min(1440, Math.round(Number(newMinutes) || 30)));
    setNewGroups((prev) => [
      ...prev,
      {
        tempId,
        label,
        start: newStart || '19:00',
        end: newEnd || '22:30',
        minutes: mins,
        color: newColor,
      },
    ]);
    setNewLabel('');
    setCreatingGroup(false);
  };

  const buildNextPolicy = () => applyAppChangeDecisions(config, decisions, newGroups);

  const handlePrimarySubmit = async () => {
    if (!hasSelectedChanges) {
      await onDismissAll();
      onClose();
      return;
    }
    setError('');
    if (mode === 'readonly') {
      const text = buildGuardianChangeRequestText(events, decisions, config, newGroups);
      onAskGuardian(text);
      onClose();
      return;
    }
    const nextPolicy = buildNextPolicy();
    if (mode === 'proposal') {
      onStageToRules(nextPolicy);
      onClose();
      return;
    }
    setSubmitting(true);
    try {
      const changedCount = Object.values(decisions).filter(
        (d) => d && d !== 'ignore' && d !== 'keep',
      ).length;
      await onApplyDirect(
        nextPolicy,
        '根据应用变动更新规则组',
        `已处理 ${changedCount} 项应用安装/卸载规则调整`,
      );
      await onDismissAll();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '应用规则更新失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      ref={modalFocus}
      role="dialog"
      aria-modal="true"
      aria-label="编辑应用变动规则组"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card app-change-modal" data-tour="app-change-modal">
        <div className="app-change-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="app-change-modal-icon">
              <SlidersHorizontal size={18} />
            </span>
            <div>
              <h2 style={{ margin: 0, fontSize: 17 }}>检测到应用变动 · 快捷编辑规则组</h2>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                为新安装的应用分配规则组，或清理已卸载应用的残留规则
              </div>
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="app-change-modal-body">
          {installedEvents.length > 0 && (
            <section className="app-change-section">
              <div className="app-change-section-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <PackagePlus size={14} style={{ color: 'var(--accent)' }} />
                  <strong>新安装的应用（{installedEvents.length}）</strong>
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setCreatingGroup((v) => !v)}
                >
                  <Plus size={13} />
                  新建规则组
                </button>
              </div>

              {creatingGroup && (
                <div className="app-change-new-group">
                  <input
                    type="text"
                    className="text-input"
                    placeholder="规则组名称（如：游戏、视频）"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                  />
                  <div className="app-change-new-group-row">
                    <label>
                      时段
                      <input type="time" className="text-input" value={newStart} onChange={(e) => setNewStart(e.target.value)} />
                      –
                      <input type="time" className="text-input" value={newEnd} onChange={(e) => setNewEnd(e.target.value)} />
                    </label>
                    <label>
                      每日限额
                      <input
                        type="number"
                        className="text-input"
                        min={0}
                        max={1440}
                        style={{ width: 72 }}
                        value={newMinutes}
                        onChange={(e) => setNewMinutes(e.target.value)}
                      />
                      分钟
                    </label>
                  </div>
                  <div className="app-change-new-group-row">
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {GROUP_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          aria-label={`选择颜色 ${c}`}
                          className={`app-change-color-dot${newColor === c ? ' active' : ''}`}
                          style={{ background: c }}
                          onClick={() => setNewColor(c)}
                        />
                      ))}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCreatingGroup(false)}>
                        取消
                      </button>
                      <button type="button" className="btn btn-sm btn-primary" disabled={!newLabel.trim()} onClick={handleCreateGroup}>
                        添加组
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="app-change-rows">
                {installedEvents.map((ev) => {
                  const proc = normalizeProcessName(ev.process);
                  const prot = isProtectedRestrictedApp(proc);
                  const val = decisions[proc] ?? 'ignore';
                  return (
                    <div key={ev.id} className="app-change-row">
                      <div className="app-change-row-info">
                        <strong>{ev.label}</strong>
                        <small>{proc}</small>
                        {prot.protectedApp && (
                          <span className="app-change-prot-tag">
                            <ShieldAlert size={11} /> {prot.reason}
                          </span>
                        )}
                      </div>
                      <select
                        className="text-input app-change-select"
                        aria-label={`为 ${ev.label} 选择规则归属`}
                        value={val}
                        onChange={(e) =>
                          setDecisions((prev) => ({
                            ...prev,
                            [proc]: e.target.value as AppChangeDecision,
                          }))
                        }
                      >
                        <option value="ignore">暂不分配</option>
                        <option value="allowed">加入「常驻放行」</option>
                        {!prot.protectedApp && (
                          <>
                            <option value="patterns">加入「受控拦截」</option>
                            {config.appGroups.map((g) => (
                              <option key={g.id} value={`group:${g.id}`}>
                                规则组：{g.label}（{g.minutes}m）
                              </option>
                            ))}
                            {newGroups.map((g) => (
                              <option key={g.tempId} value={`new-group:${g.tempId}`}>
                                [新建] 规则组：{g.label}（{g.minutes}m）
                              </option>
                            ))}
                          </>
                        )}
                      </select>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {referencedUninstalled.length > 0 && (
            <section className="app-change-section">
              <div className="app-change-section-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <PackageMinus size={14} style={{ color: 'var(--vermilion)' }} />
                  <strong>已卸载的应用（已关联规则 · {referencedUninstalled.length}）</strong>
                </span>
              </div>
              <div className="app-change-rows">
                {referencedUninstalled.map((ev) => {
                  const proc = normalizeProcessName(ev.process);
                  const refs = findAppRuleReferences(config, proc);
                  const checked = (decisions[proc] ?? 'cleanup') === 'cleanup';
                  return (
                    <label key={ev.id} className="app-change-row is-checkbox">
                      <div className="app-change-row-info">
                        <strong>{ev.label}</strong>
                        <small>{proc} · 关联：{refs.labels.join('、')}</small>
                      </div>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                        <input
                          type="checkbox"
                          className="switch-input"
                          checked={checked}
                          onChange={(e) =>
                            setDecisions((prev) => ({
                              ...prev,
                              [proc]: e.target.checked ? 'cleanup' : 'keep',
                            }))
                          }
                        />
                        从现有规则中清理
                      </span>
                    </label>
                  );
                })}
              </div>
            </section>
          )}

          {unreferencedUninstalled.length > 0 && (
            <details className="app-change-unreferenced">
              <summary>其他已卸载应用（未关联任何规则 · {unreferencedUninstalled.length}）</summary>
              <div className="app-change-unreferenced-list">
                {unreferencedUninstalled.map((ev) => (
                  <span key={ev.id} className="chip">
                    {ev.label} ({ev.process})
                  </span>
                ))}
              </div>
            </details>
          )}

          {error && <div className="app-change-error">{error}</div>}
        </div>

        <div className="app-change-modal-foot">
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
              稍后处理
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                void onDismissAll();
                onClose();
              }}
            >
              忽略全部
            </button>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {mode === 'direct' && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  onStageToRules(buildNextPolicy());
                  onClose();
                }}
              >
                在规则页继续编辑
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={submitting}
              onClick={() => void handlePrimarySubmit()}
            >
              {submitting
                ? '正在签名生效…'
                : !hasSelectedChanges
                  ? '确认并清除提醒'
                  : mode === 'direct'
                    ? '应用并签名'
                    : mode === 'proposal'
                      ? '载入规则草稿以提交审批'
                      : '向守护助手申请调整'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
