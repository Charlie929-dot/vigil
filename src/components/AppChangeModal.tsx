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
import { ModalLayer } from './ModalLayer';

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
  const [newGroupAssignees, setNewGroupAssignees] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const installedEvents = useMemo(
    () => events.filter((e) => e.kind === 'installed'),
    [events],
  );
  const assignableInstalled = useMemo(
    () =>
      installedEvents.filter((e) => !isProtectedRestrictedApp(normalizeProcessName(e.process)).protectedApp),
    [installedEvents],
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
      const next: Record<string, AppChangeDecision> = {};
      for (const ev of events) {
        const proc = normalizeProcessName(ev.process);
        if (!justOpened && Object.prototype.hasOwnProperty.call(prev, proc)) {
          next[proc] = prev[proc];
          continue;
        }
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

  if (!open || events.length === 0) return null;

  const hasSelectedChanges = Object.values(decisions).some(
    (d) => d && d !== 'ignore' && d !== 'keep',
  );
  const unassignedNewGroups = newGroups.filter(
    (g) => !Object.values(decisions).includes(`new-group:${g.tempId}`),
  );

  const openCreateGroupForm = () => {
    setCreatingGroup((prev) => {
      const nextOpen = !prev;
      if (nextOpen) {
        const defaultProcs = assignableInstalled
          .map((e) => normalizeProcessName(e.process))
          .filter((proc) => (decisions[proc] ?? 'ignore') === 'ignore');
        setNewGroupAssignees(defaultProcs);
      }
      return nextOpen;
    });
  };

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
    if (newGroupAssignees.length > 0) {
      setDecisions((prev) => {
        const next = { ...prev };
        for (const proc of newGroupAssignees) {
          next[proc] = `new-group:${tempId}`;
        }
        return next;
      });
    }
    setNewLabel('');
    setNewGroupAssignees([]);
    setCreatingGroup(false);
  };

  const applyBatchInstalledDecision = (decision: 'ignore' | 'allowed') => {
    setDecisions((prev) => {
      const next = { ...prev };
      for (const ev of installedEvents) {
        next[normalizeProcessName(ev.process)] = decision;
      }
      return next;
    });
  };

  const buildNextPolicy = () => applyAppChangeDecisions(config, decisions, newGroups);

  const handlePrimarySubmit = async () => {
    if (submitting) return;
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
    <ModalLayer
      label="编辑应用变动规则组"
      onClose={onClose}
      canClose={!submitting}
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
          <button type="button" className="icon-btn" aria-label="关闭" disabled={submitting} onClick={onClose} data-tool="command">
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
                <div className="app-change-batch-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => applyBatchInstalledDecision('ignore')} data-tool="command"
                  >
                    全部暂不分配
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => applyBatchInstalledDecision('allowed')} data-tool="command"
                  >
                    全部设为不限时
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={openCreateGroupForm} data-tool="command"
                  >
                    <Plus size={13} />
                    新建规则组
                  </button>
                </div>
              </div>

              {unassignedNewGroups.length > 0 && (
                <div className="app-change-orphan-hint" role="status">
                  新建规则组「{unassignedNewGroups.map((g) => g.label).join('」「')}」尚未分配应用；请从下方下拉框选择后提交，否则不会保存空组。
                </div>
              )}

              <div className="app-change-rows">
                {installedEvents.map((ev, idx) => {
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
                        data-autofocus={idx === 0 ? true : undefined}
                        className="text-input app-change-select"
                        aria-label={`为 ${ev.label} 选择规则归属`}
                        value={val}
                        onChange={(e) =>
                          setDecisions((prev) => ({
                            ...prev,
                            [proc]: e.target.value as AppChangeDecision,
                          }))
                        } data-tool="settings"
                      >
                        <option value="ignore" data-tool="command">暂不分配</option>
                        <option value="allowed" data-tool="command">加入「不限时白名单」</option>
                        {!prot.protectedApp && (
                          <>
                            <option value="patterns" data-tool="command">加入「受限应用列表」</option>
                            {config.appGroups.map((g) => (
                              <option key={g.id} value={`group:${g.id}`} data-tool="command">
                                规则组：{g.label}（{g.minutes}m）
                              </option>
                            ))}
                            {newGroups.map((g) => (
                              <option key={g.tempId} value={`new-group:${g.tempId}`} data-tool="command">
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

              {creatingGroup && (
                <div className="app-change-new-group">
                  <input
                    type="text"
                    className="text-input"
                    placeholder="规则组名称（如：游戏、视频）"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)} data-tool="settings"
                  />
                  <div className="app-change-new-group-row">
                    <label>
                      时段
                      <input type="time" className="text-input" value={newStart} onChange={(e) => setNewStart(e.target.value)} data-tool="settings" />
                      –
                      <input type="time" className="text-input" value={newEnd} onChange={(e) => setNewEnd(e.target.value)} data-tool="settings" />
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
                        onChange={(e) => setNewMinutes(e.target.value)} data-tool="settings"
                      />
                      分钟
                    </label>
                  </div>
                  {assignableInstalled.length > 0 && (
                    <div className="app-change-assign-list">
                      <span className="app-change-assign-title">立即加入该规则组：</span>
                      <div className="app-change-assign-items">
                        {assignableInstalled.map((ev) => {
                          const proc = normalizeProcessName(ev.process);
                          const checked = newGroupAssignees.includes(proc);
                          return (
                            <label key={ev.id} className="app-change-assign-item">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setNewGroupAssignees((prev) =>
                                    e.target.checked
                                      ? [...prev, proc]
                                      : prev.filter((p) => p !== proc),
                                  )
                                } data-tool="settings"
                              />
                              <span>{ev.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <div className="app-change-new-group-row">
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {GROUP_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          aria-label={`选择颜色 ${c}`}
                          className={`app-change-color-dot${newColor === c ? ' active' : ''}`}
                          style={{ background: c }}
                          onClick={() => setNewColor(c)} data-tool="command"
                        />
                      ))}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCreatingGroup(false)} data-tool="command">
                        取消
                      </button>
                      <button type="button" className="btn btn-sm btn-primary" disabled={!newLabel.trim()} onClick={handleCreateGroup} data-tool="command">
                        添加组
                      </button>
                    </div>
                  </div>
                </div>
              )}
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
                    <div key={ev.id} className="app-change-row">
                      <div className="app-change-row-info">
                        <strong>{ev.label}</strong>
                        <small>{proc} · 关联：{refs.labels.join('、')}</small>
                      </div>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                        <input
                          type="checkbox"
                          className="switch-input"
                          aria-label={`从现有规则中清理 ${ev.label}（${proc}）`}
                          checked={checked}
                          onChange={(e) =>
                            setDecisions((prev) => ({
                              ...prev,
                              [proc]: e.target.checked ? 'cleanup' : 'keep',
                            }))
                          } data-tool="settings"
                        />
                        从现有规则中清理
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {unreferencedUninstalled.length > 0 && (
            <details className="app-change-unreferenced">
              <summary data-tool="command">其他已卸载应用（未关联任何规则 · {unreferencedUninstalled.length}）</summary>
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
            <button type="button" className="btn btn-sm btn-ghost" disabled={submitting} onClick={onClose} data-tool="command">
              稍后处理
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={submitting}
              onClick={() => {
                void onDismissAll();
                onClose();
              }} data-tool="command"
            >
              忽略全部
            </button>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {mode === 'direct' && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={submitting}
                onClick={() => {
                  onStageToRules(buildNextPolicy());
                  onClose();
                }} data-tool="command"
              >
                在规则页继续编辑
              </button>
            )}
            <button
              type="button"
              data-autofocus={installedEvents.length === 0 ? true : undefined}
              className="btn btn-primary btn-sm"
              disabled={submitting}
              onClick={() => void handlePrimarySubmit()} data-tool="command"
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
    </ModalLayer>
  );
}
