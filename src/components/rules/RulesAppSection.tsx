import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { Check, GripVertical, Layers, Monitor, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { ModePreview, RuleGuide } from '../RuleGuide';
import { BackgroundShieldExample } from '../BackgroundShieldExample';
import { formatAppLabel, groupBudget, normalizeProcessName, RECOGNIZED_BROWSERS } from '../../engine/policy';
import { GROUP_COLOR_PALETTE, normalizeMinutesInput, SHARED_QUOTA_PRESETS } from './rulesModel';
import type { AppRecordTarget, RulesFeedbackFn } from './rulesModel';
import type { RulesController } from './useRulesController';

export function RulesAppSection({ c, feedback }: { c: RulesController; feedback: RulesFeedbackFn }) {
  const { isRemoteManaged, panelAnimClass, saving, stale, draft, detected, drag, apps, env } = c;
  const { config, invalid, setInvalid, stage } = draft;
  const { activeGrant, onAskGuardian, onListInstalledApps, onListWindows, onSubscribeVisitedApp, policyDigest, runtime } = env;

  const [appPoolCollapsed, setAppPoolCollapsed] = useState(false);
  const [newAllowedApp, setNewAllowedApp] = useState('');
  const [newPatternApp, setNewPatternApp] = useState('');
  const [newGroupMemberApp, setNewGroupMemberApp] = useState('');
  const [recordingAppTarget, setRecordingAppTarget] = useState<AppRecordTarget | null>(null);
  const [recordedApps, setRecordedApps] = useState<string[]>([]);
  const [sharedQuotaInput, setSharedQuotaInput] = useState(String(config.dailyLimitMinutes));
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [sliderPreview, setSliderPreview] = useState<{ groupId: string; minutes: number } | null>(null);
  const sliderDraggingRef = useRef<string | null>(null);

  useEffect(() => {
    setSharedQuotaInput(String(config.dailyLimitMinutes));
  }, [config.dailyLimitMinutes]);

  useEffect(() => {
    const grp = apps.editingGroupId ? config.appGroups.find((g) => g.id === apps.editingGroupId) : null;
    setEditingLabel(grp?.label ?? '');
    setNewGroupMemberApp('');
    setSliderPreview(null);
    sliderDraggingRef.current = null;
  }, [apps.editingGroupId, config.appGroups]);

  useEffect(() => {
    if (confirmDeleteGroupId && !config.appGroups.some((g) => g.id === confirmDeleteGroupId)) {
      setConfirmDeleteGroupId(null);
    }
  }, [confirmDeleteGroupId, config.appGroups]);

  useEffect(() => {
    if (isRemoteManaged || saving || stale) {
      setRecordingAppTarget(null);
      setRecordedApps([]);
    }
  }, [isRemoteManaged, saving, stale]);

  useEffect(() => {
    if (!recordingAppTarget || !onSubscribeVisitedApp || isRemoteManaged || saving || stale) {
      return;
    }
    return onSubscribeVisitedApp((rawProc) => {
      const clean = normalizeProcessName(rawProc);
      if (!clean) return;
      if (apps.applyAppToRecordedTarget(recordingAppTarget, clean)) {
        setRecordedApps((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      }
    });
  }, [recordingAppTarget, onSubscribeVisitedApp, isRemoteManaged, saving, stale, apps.applyAppToRecordedTarget]);

  const toggleAppRecording = (target: AppRecordTarget) => {
    setInvalid(undefined);
    setRecordedApps([]);
    setRecordingAppTarget((prev) => {
      if (!prev || prev.kind !== target.kind) return target;
      if (prev.kind === 'group' && target.kind === 'group' && prev.groupId !== target.groupId) return target;
      return null;
    });
  };

  const commitSharedQuota = (raw: string) => {
    const mins = normalizeMinutesInput(raw, config.dailyLimitMinutes);
    setSharedQuotaInput(String(mins));
    if (mins !== config.dailyLimitMinutes) {
      stage({ ...config, dailyLimitMinutes: mins });
    }
  };

  const newGroupDrop = drag.dropZoneProps(
    'new-group',
    (target) => target.kind === 'new-group',
    Boolean(drag.dragState?.allProtected),
  );

  return (
<>
          <section className={`card ${panelAnimClass}`} key="cat-apps" data-tour="rules-apps">
            <div className="card-header">
              <h2 className="card-title">
                <Layers size={17} />
                应用窗口管控
              </h2>
              {!isRemoteManaged && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    {...(!apps.showNewGroupForm && newGroupDrop)}
                    aria-expanded={apps.showNewGroupForm}
                    onClick={apps.toggleNewGroupModal} data-tool="command"
                  >
                    {apps.showNewGroupForm ? <X size={13} /> : <Plus size={13} />}
                    {apps.showNewGroupForm ? '收起' : '新建应用组'}
                  </button>
                  <ModePreview config={config} apply={()=>stage({...config,mode:config.mode==='whitelist'?'blacklist':'whitelist'})}/>
                </div>
              )}
            </div>

            <RuleGuide config={config}/>
            <BackgroundShieldExample />
            {/* Detected Apps Pool (hybrid: running + installed + system apps) */}
            <div
              className="detected-apps-card"
              {...drag.dropZoneProps('detected', (t) => t.kind === 'detected', false)}
            >
              <div className="detected-apps-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="detected-apps-title">
                    <Monitor size={14} />
                    应用库（{detected.counts.all} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">
                      {drag.isDragging
                        ? '拖放至此处可从原分组/清单移出'
                        : '已聚合运行中、已安装与系统应用，可搜索并自由拖放'}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {(onListWindows || onListInstalledApps) && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={detected.loading}
                      onClick={() => void detected.refresh(true)} data-tool="command"
                    >
                      <RefreshCw size={12} className={detected.loading ? 'rule-spin' : ''} />
                      {detected.loading ? '扫描中…' : '刷新'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setAppPoolCollapsed((v) => !v)} data-tool="command"
                  >
                    {appPoolCollapsed ? '展开应用库' : '收起'}
                  </button>
                </div>
              </div>

              {!appPoolCollapsed && (detected.items.length > 0 || detected.loading) && (
                <div className="detected-apps-toolbar" aria-busy={detected.loading || undefined}>
                  <div className="detected-source-tabs" role="tablist" aria-label="应用来源筛选">
                    {(
                      [
                        ['all', `全部 ${detected.counts.all}`],
                        ['running', `运行中 ${detected.counts.running}`],
                        ['installed', `已安装 ${detected.counts.installed}`],
                        ['system', `系统应用 ${detected.counts.system}`],
                      ] as const
                    ).map(([id, text]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={detected.filterTab === id}
                        className={`pill-choice sm ${detected.filterTab === id ? 'active' : ''}`}
                        onClick={() => detected.setFilterTab(id)} data-tool="command"
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                  {!isRemoteManaged && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`pill-choice sm ${drag.brushMode ? 'active' : ''}`}
                        aria-pressed={drag.brushMode}
                        title="开启后可直接在应用上按住涂抹多选或取消选中"
                        onClick={() => drag.setBrushMode((v) => !v)} data-tool="command"
                      >
                        <Pencil size={11} />
                        {drag.brushMode ? '涂抹多选中' : '涂抹多选'}
                      </button>
                      {detected.filtered.length > 0 && (
                        <button
                          type="button"
                          className="pill-choice sm"
                          onClick={drag.selectAllFiltered} data-tool="command"
                        >
                          全选当前
                        </button>
                      )}
                    </div>
                  )}
                  <div className="detected-search-wrap">
                    <Search size={13} className="detected-search-icon" />
                    <input
                      type="text"
                      className="text-input detected-search-input"
                      aria-label="搜索应用名或进程名"
                      placeholder="搜索应用名或进程名…"
                      value={detected.search}
                      onChange={(e) => detected.setSearch(e.target.value)} data-tool="search"
                    />
                    {detected.search && (
                      <button
                        type="button"
                        className="detected-search-clear"
                        aria-label="清除搜索"
                        onClick={() => detected.setSearch('')} data-tool="command"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!appPoolCollapsed && (
              <div
                ref={drag.gridRef}
                className="detected-apps-grid"
                data-brush-mode={drag.brushMode ? 'true' : undefined}
                data-brushing={drag.brushingActive ? 'true' : undefined}
                onPointerDown={drag.startBrushSelect} data-tool="command"
              >
                {detected.items.length === 0 ? (
                  <span className="detected-app-empty">
                    {(!onListWindows && !onListInstalledApps) || !runtime.isDesktop
                      ? '当前非桌面端环境，暂无法扫描本机应用；下方已配置的应用仍可自由拖拽。'
                      : detected.loading
                        ? '正在扫描运行中、已安装与系统应用…'
                        : detected.loadedOnce
                          ? '未检测到应用，点击「刷新」重新扫描。'
                          : '正在准备应用扫描…'}
                  </span>
                ) : detected.filtered.length === 0 ? (
                  <span className="detected-app-empty">
                    当前筛选或搜索下没有匹配的应用
                  </span>
                ) : (
                  detected.filtered.map((entry) => {
                    const placement = apps.appPlacementMap.get(entry.process);
                    const draggingSelf = drag.isChipDragging(entry.process, 'detected');
                    const isSelected = drag.selectedApps.has(entry.process);
                    const isRunning = entry.sources.includes('running');
                    const isSystemOnly = entry.sources.includes('system') && !entry.sources.includes('installed');
                    return (
                      <div
                        key={entry.process}
                        tabIndex={0}
                        aria-selected={isSelected}
                        className="rule-drag-chip"
                        style={
                          {
                            ...(placement?.color ? { '--chip-color': placement.color } : {}),
                          } as React.CSSProperties
                        }
                        data-app-chip={entry.process}
                        data-selected={isSelected ? 'true' : undefined}
                        data-dragging={draggingSelf ? 'true' : undefined}
                        data-placed={placement?.kind}
                        data-protected={entry.protectedApp ? 'true' : undefined}
                        title={
                          [
                            entry.label !== entry.process ? `${entry.label} (${entry.process})` : entry.process,
                            isRunning ? '运行中' : isSystemOnly ? '系统应用' : '已安装',
                            entry.title ? `窗口：${entry.title}` : '',
                            entry.path ? `路径：${entry.path}` : '',
                            entry.protectedApp ? entry.protectionReason : '',
                            !isRemoteManaged
                              ? drag.brushMode
                                ? '按住涂抹多选/取消 · 右键或 Shift+F10 设置分组'
                                : '点击或 Enter/Space 多选 · 右键或 Shift+F10 设置分组 · 拖拽移动'
                              : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        }
                        onPointerDown={(e) => drag.startChipDrag(e, entry.process, { kind: 'detected' })}
                        onContextMenu={(e) => drag.openContextMenu(e, entry.process, { kind: 'detected' })}
                        onKeyDown={(e) => {
                          if (isRemoteManaged) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            drag.toggleChipSelection(entry.process, e.shiftKey);
                          } else if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                            e.preventDefault();
                            drag.openContextMenuFromElement(e.currentTarget, entry.process, { kind: 'detected' });
                          }
                        }} data-tool="command"
                      >
                        {isSelected ? (
                          <Check size={12} className="rule-select-check" />
                        ) : (
                          !isRemoteManaged && <GripVertical size={12} className="rule-grip" />
                        )}
                        {isRunning && <span className="rule-live-dot" aria-label="运行中" />}
                        <span>{entry.label}</span>
                        {entry.protectedApp ? (
                          <span className="rule-chip-tag">
                            {RECOGNIZED_BROWSERS.has(entry.process) ? '浏览器' : '系统'}
                          </span>
                        ) : placement ? (
                          <span className="rule-chip-tag">{placement.label}</span>
                        ) : isSystemOnly ? (
                          <span className="rule-chip-tag">系统</span>
                        ) : (
                          <span className="rule-chip-tag">未分配</span>
                        )}
                        {!isRemoteManaged && (
                          <button
                            type="button"
                            className="rule-chip-menu-btn"
                            aria-label={`打开 ${entry.label} 分组菜单`}
                            title="打开分组菜单"
                            onClick={(e) => {
                              e.stopPropagation();
                              drag.openContextMenuFromElement(e.currentTarget, entry.process, { kind: 'detected' });
                            }} data-tool="command"
                          >
                            <MoreHorizontal size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              )}

              {!isRemoteManaged && (
                <div className="rule-fold" data-open={drag.selectedApps.size > 0} inert={drag.selectedApps.size === 0}>
                  <div className="rule-fold-inner">
                    <div className="rule-batch-bar">
                      <span className="rule-batch-count">
                        已选 <strong>{drag.selectedApps.size}</strong> 个应用
                      </span>
                      <div className="rule-batch-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            apps.performMoveApps(Array.from(drag.selectedApps), { kind: 'detected' }, { kind: 'allowed' })
                          } data-tool="command"
                        >
                          设为不限时
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            apps.performMoveApps(Array.from(drag.selectedApps), { kind: 'detected' }, { kind: 'patterns' })
                          } data-tool="command"
                        >
                          加入受限
                        </button>
                        {config.appGroups.map((g) => (
                          <button
                            key={g.id}
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              apps.performMoveApps(
                                Array.from(drag.selectedApps),
                                { kind: 'detected' },
                                { kind: 'group', groupId: g.id },
                              )
                            } data-tool="command"
                          >
                            <span className="group-swatch" style={{ background: g.color }} />
                            移至 {g.label}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            apps.performMoveApps(Array.from(drag.selectedApps), { kind: 'detected' }, { kind: 'new-group' })
                          } data-tool="command"
                        >
                          <Plus size={12} />
                          新建分组
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={drag.selectAllFiltered} data-tool="command"
                        >
                          全选当前
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={drag.clearSelection} data-tool="command"
                        >
                          取消选择
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

            </div>

            {recordingAppTarget && (
              <div className="domain-record-banner" role="status">
                <span className="domain-record-dot" aria-hidden="true" />
                <span>
                  正在录制应用到「
                  {recordingAppTarget.kind === 'allowed'
                    ? '不限时白名单'
                    : recordingAppTarget.kind === 'patterns'
                      ? '受限应用列表'
                      : config.appGroups.find((g) => g.id === recordingAppTarget.groupId)?.label || '应用组'}
                  」· 切换到对应应用窗口即可自动添加，完成后点击悬浮球返回
                  {recordedApps.length > 0
                    ? `（已录 ${recordedApps.length} 个，最新：${formatAppLabel(recordedApps[recordedApps.length - 1])}）`
                    : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setRecordingAppTarget(null);
                    setRecordedApps([]);
                  }} data-tool="command"
                >
                  停止录制
                </button>
              </div>
            )}

            {config.mode === 'whitelist' ? (
              <div
                className="app-list-editor-card"
                {...drag.dropZoneProps('allowed', (t) => t.kind === 'allowed', false)}
              >
                <div className="app-list-editor-head">
                  <div style={{ minWidth: 0 }}>
                    <strong style={{ fontSize: 13.5 }}>
                      其他应用与网站每天共享 {config.dailyLimitMinutes} 分钟
                    </strong>
                  </div>
                  {!isRemoteManaged && (
                    <div className="shared-quota-controls">
                      <div className="shared-quota-presets" role="group" aria-label="快捷共享额度">
                        {SHARED_QUOTA_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`pill-choice sm ${config.dailyLimitMinutes === preset ? 'active' : ''}`}
                            onClick={() => stage({ ...config, dailyLimitMinutes: preset })} data-tool="command"
                          >
                            {preset}m
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          stage({ ...config, dailyLimitMinutes: Math.max(0, config.dailyLimitMinutes - 5) })
                        } data-tool="command"
                      >
                        -5m
                      </button>
                      <input
                        type="number"
                        min={0}
                        max={1440}
                        aria-label="共享每日额度分钟数"
                        className="text-input mono shared-quota-input"
                        value={sharedQuotaInput}
                        onChange={(e) => setSharedQuotaInput(e.target.value)}
                        onBlur={() => commitSharedQuota(sharedQuotaInput)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitSharedQuota(sharedQuotaInput);
                          }
                        }} data-tool="settings"
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          stage({ ...config, dailyLimitMinutes: Math.min(1440, config.dailyLimitMinutes + 5) })
                        } data-tool="command"
                      >
                        +5m
                      </button>
                    </div>
                  )}
                </div>

                <div className="app-list-subhead">
                  <span className="field-label">
                    不限时应用白名单（{config.allowed.length} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">拖入此处即可不限时（夜间宵禁仍优先，需签名后生效）</span>
                  )}
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingAppTarget?.kind === 'allowed' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleAppRecording({ kind: 'allowed' })} data-tool="command"
                    >
                      {recordingAppTarget?.kind === 'allowed' ? '● 停止录制' : '● 录制应用'}
                    </button>
                  )}
                </div>

                <div className="domain-list-wrap">
                  {config.allowed.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      将不限时应用拖到这里
                    </span>
                  )}
                  {config.allowed.map((app) => (
                    <span
                      key={app}
                      className="domain-pill allow rule-drag-chip"
                      title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或移至其他分组' : ''}`}
                      data-drop-app={app}
                      data-drop-app-zone="allowed"
                      data-dragging={drag.isChipDragging(app, 'allowed') ? 'true' : undefined}
                      data-drop-before={drag.isDropBefore('allowed', app) ? 'true' : undefined}
                      onPointerDown={(e) => drag.startChipDrag(e, app, { kind: 'allowed' })}
                      onContextMenu={(e) => drag.openContextMenu(e, app, { kind: 'allowed' })} data-tool="command"
                    >
                      {!isRemoteManaged && <GripVertical size={11} className="rule-grip" />}
                      {formatAppLabel(app)}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除不限时应用 ${app}`}
                          onClick={() => apps.handleRemoveAllowedApp(app)} data-tool="command"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>

                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (apps.handleAddAllowedApp(newAllowedApp)) setNewAllowedApp('');
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 12 }}
                      placeholder="添加不限时进程名，例如 obsidian、notion"
                      aria-invalid={invalid?.field === 'allowApp'}
                      aria-describedby={invalid?.field === 'allowApp' ? 'rule-feedback' : undefined}
                      value={newAllowedApp}
                      onChange={(e) => setNewAllowedApp(e.target.value)} data-tool="settings"
                    />
                    <button type="submit" className="btn btn-sm" style={{ height: 32 }} data-tool="command">
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('allowApp')}
                  </form>
                )}
              </div>
            ) : (
              <div
                className="app-list-editor-card"
                {...drag.dropZoneProps(
                  'patterns',
                  (t) => t.kind === 'patterns',
                  Boolean(drag.dragState?.allProtected),
                )}
              >
                <div className="app-list-subhead">
                  <span className="field-label">
                    受限应用列表（黑名单模式 · {config.patterns.length} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">拖入此处即可加入受限清单</span>
                  )}
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingAppTarget?.kind === 'patterns' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleAppRecording({ kind: 'patterns' })} data-tool="command"
                    >
                      {recordingAppTarget?.kind === 'patterns' ? '● 停止录制' : '● 录制应用'}
                    </button>
                  )}
                </div>

                <div className="domain-list-wrap">
                  {config.patterns.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      将受限应用拖到这里
                    </span>
                  )}
                  {config.patterns.map((app) => (
                    <span
                      key={app}
                      className="domain-pill block rule-drag-chip"
                      title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或移至其他分组' : ''}`}
                      data-drop-app={app}
                      data-drop-app-zone="patterns"
                      data-dragging={drag.isChipDragging(app, 'patterns') ? 'true' : undefined}
                      data-drop-before={drag.isDropBefore('patterns', app) ? 'true' : undefined}
                      onPointerDown={(e) => drag.startChipDrag(e, app, { kind: 'patterns' })}
                      onContextMenu={(e) => drag.openContextMenu(e, app, { kind: 'patterns' })} data-tool="command"
                    >
                      {!isRemoteManaged && <GripVertical size={11} className="rule-grip" />}
                      {formatAppLabel(app)}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除受限应用 ${app}`}
                          onClick={() => apps.handleRemovePatternApp(app)} data-tool="command"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>

                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (apps.handleAddPatternApp(newPatternApp)) setNewPatternApp('');
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 12 }}
                      placeholder="添加受限进程名，例如 steam、discord"
                      aria-invalid={invalid?.field === 'pattern'}
                      aria-describedby={invalid?.field === 'pattern' ? 'rule-feedback' : undefined}
                      value={newPatternApp}
                      onChange={(e) => setNewPatternApp(e.target.value)} data-tool="settings"
                    />
                    <button type="submit" className="btn btn-sm" style={{ height: 32 }} data-tool="command">
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('pattern')}
                  </form>
                )}
              </div>
            )}

            <div className="rule-groups-section-head">
              <strong>应用管控分组（{config.appGroups.length}）</strong>
              {!isRemoteManaged && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  {...newGroupDrop}
                  onClick={apps.openNewGroupModal} data-tool="command"
                >
                  <Plus size={13} />
                  新建应用组
                </button>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {config.appGroups.length === 0 && (
                <div className="empty-subtle-box">
                  <span>尚未配置任何应用管控分组</span>
                  {!isRemoteManaged && (
                    <button type="button" className="btn btn-sm" onClick={apps.openNewGroupModal} data-tool="command">
                      <Plus size={13} />
                      添加应用组
                    </button>
                  )}
                </div>
              )}

              {config.appGroups.map((group) => {
                const { cap, used, balance } = groupBudget(group, activeGrant, policyDigest);
                const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100;
                const isEditing = !isRemoteManaged && apps.editingGroupId === group.id;
                const groupZoneKey = `group:${group.id}`;

                return (
                  <div
                    key={group.id}
                    data-group-card-id={group.id}
                    data-just-created={apps.justCreatedGroupId === group.id ? 'true' : undefined}
                    className="group-item rule-group-card-enter"
                    data-editing={isEditing ? 'true' : undefined}
                    {...drag.dropZoneProps(
                      groupZoneKey,
                      (t) => t.kind === 'group' && t.groupId === group.id,
                      Boolean(drag.dragState?.allProtected),
                    )}
                  >
                    <div className="group-top">
                      <div className="group-name">
                        <span className="group-swatch" style={{ background: group.color }} />
                        <span>{group.label}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                          <button
                            type="button"
                            className={`pill-choice sm ${recordingAppTarget?.kind === 'group' && recordingAppTarget.groupId === group.id ? 'active domain-record-btn-on' : ''}`}
                            onClick={() => toggleAppRecording({ kind: 'group', groupId: group.id })} data-tool="command"
                          >
                            {recordingAppTarget?.kind === 'group' && recordingAppTarget.groupId === group.id
                              ? '● 停止录制'
                              : '● 录制应用'}
                          </button>
                        )}
                        <span className="mono" style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                          {group.start}–{group.end} · {Math.floor(used)}/{cap}m
                          {balance > 0 && ` · 加时余 ${Math.ceil(balance)}m`}
                        </span>
                      </div>
                    </div>

                    <div className="group-bar-track">
                      <div className="group-bar-fill" style={{ width: `${pct}%`, background: group.color }} />
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div className="group-apps-row">
                        {group.apps.length === 0 && (
                          <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                            分组内暂无应用（可直接拖入）
                          </span>
                        )}
                        {group.apps.map((app) => (
                          <span
                            key={app}
                            className="code-tag code-tag-editable rule-drag-chip rule-drag-chip-code"
                            title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或拖入其他分组' : ''}`}
                            data-drop-app={app}
                            data-drop-app-zone={groupZoneKey}
                            data-dragging={drag.isChipDragging(app, 'group', group.id) ? 'true' : undefined}
                            data-drop-before={drag.isDropBefore('group', app, group.id) ? 'true' : undefined}
                            onPointerDown={(e) =>
                              drag.startChipDrag(e, app, { kind: 'group', groupId: group.id })
                            }
                            onContextMenu={(e) =>
                              drag.openContextMenu(e, app, { kind: 'group', groupId: group.id })
                            } data-tool="command"
                          >
                            {!isRemoteManaged && <GripVertical size={10} className="rule-grip" />}
                            <span>{formatAppLabel(app)}</span>
                            {!isRemoteManaged && (
                              <button
                                type="button"
                                aria-label={`从 ${group.label} 移除 ${app}`}
                                onClick={() => apps.handleRemoveGroupApp(group, app)} data-tool="command"
                              >
                                <X size={10} />
                              </button>
                            )}
                          </span>
                        ))}
                      </div>

                      {isRemoteManaged ? (
                        <button
                          className="btn btn-sm"
                          onClick={() => onAskGuardian(`我想申请调整「${group.label}」的使用时间`, group.apps[0])} data-tool="command"
                        >
                          申请调整
                        </button>
                      ) : (
                        <div className="rule-group-actions">
                          {isEditing ? (
                            <div className="rule-edit-pair">
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                title="完成编辑并保留更改到草稿"
                                onClick={() => {
                                  if (editingLabel.trim() && editingLabel.trim() !== group.label) {
                                    apps.handleGroupMetaChange(group, { label: editingLabel });
                                  }
                                  apps.handleFinishEditGroup();
                                }} data-tool="command"
                              >
                                <Check size={12} />
                                完成
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                title="取消本次编辑并还原"
                                onClick={() => apps.handleCancelEditGroup(group)} data-tool="command"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="编辑分组应用与时段"
                              onClick={() => apps.handleStartEditGroup(group)} data-tool="command"
                            >
                              <Pencil size={12} />
                              编辑
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => apps.handleGroupMinutesChange(group, -5)} data-tool="command"
                          >
                            -5m
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => apps.handleGroupMinutesChange(group, 5)} data-tool="command"
                          >
                            +5m
                          </button>
                          {confirmDeleteGroupId === group.id ? (
                            <span className="rule-inline-confirm" role="group" aria-label={`确认删除 ${group.label}`}>
                              <button
                                type="button"
                                className="btn btn-sm rule-btn-danger"
                                onClick={() => {
                                  setConfirmDeleteGroupId(null);
                                  apps.handleDeleteGroup(group);
                                }} data-tool="command"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => setConfirmDeleteGroupId(null)} data-tool="command"
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title="删除应用组"
                              aria-label={`删除应用组 ${group.label}`}
                              onClick={() => setConfirmDeleteGroupId(group.id)} data-tool="command"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {!isRemoteManaged && (
                      <div className="rule-fold" data-open={isEditing} inert={!isEditing}>
                        <div className="rule-fold-inner">
                          <div className="group-inline-editor">
                            <div className="group-meta-edit-row">
                              <label className="group-meta-name-field">
                                <span>分组名称</span>
                                <input
                                  type="text"
                                  className="text-input"
                                  maxLength={40}
                                  aria-label={`编辑 ${group.label} 分组名称`}
                                  value={isEditing ? editingLabel : group.label}
                                  onChange={(e) => setEditingLabel(e.target.value)}
                                  onBlur={() => {
                                    if (editingLabel.trim()) {
                                      apps.handleGroupMetaChange(group, { label: editingLabel });
                                    } else {
                                      setEditingLabel(group.label);
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      if (editingLabel.trim()) {
                                        apps.handleGroupMetaChange(group, { label: editingLabel });
                                      }
                                    }
                                  }} data-tool="settings"
                                />
                              </label>
                              <div className="group-meta-color-field" role="group" aria-label={`选择 ${group.label} 标识色`}>
                                <span>标识色</span>
                                <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                                  {GROUP_COLOR_PALETTE.map((swatch) => (
                                    <button
                                      key={swatch}
                                      type="button"
                                      aria-label={`选择颜色 ${swatch}`}
                                      aria-pressed={group.color === swatch}
                                      className={`app-change-color-dot${group.color === swatch ? ' active' : ''}`}
                                      style={{ background: swatch }}
                                      onClick={() => apps.handleGroupMetaChange(group, { color: swatch })} data-tool="command"
                                    />
                                  ))}
                                </div>
                              </div>
                            </div>
                            <label className="rule-budget">
                              每日额度
                              <input
                                type="range"
                                min={0}
                                max={1440}
                                step={5}
                                aria-label={`${group.label} 每日额度`}
                                style={{ '--range-fill': `${((sliderPreview?.groupId === group.id ? sliderPreview.minutes : group.minutes) / 1440) * 100}%` } as React.CSSProperties}
                                value={sliderPreview?.groupId === group.id ? sliderPreview.minutes : group.minutes}
                                onPointerDown={() => {
                                  sliderDraggingRef.current = group.id;
                                }}
                                onChange={(e) => {
                                  const nextVal = Number(e.target.value);
                                  setSliderPreview({ groupId: group.id, minutes: nextVal });
                                  if (sliderDraggingRef.current !== group.id) {
                                    apps.handleGroupMinutesSet(group, nextVal);
                                  }
                                }}
                                onPointerUp={() => {
                                  if (sliderDraggingRef.current === group.id) {
                                    sliderDraggingRef.current = null;
                                    if (sliderPreview?.groupId === group.id) {
                                      apps.handleGroupMinutesSet(group, sliderPreview.minutes);
                                      setSliderPreview(null);
                                    }
                                  }
                                }}
                                onPointerCancel={() => {
                                  sliderDraggingRef.current = null;
                                  setSliderPreview(null);
                                }}
                                onBlur={() => {
                                  if (sliderPreview?.groupId === group.id) {
                                    apps.handleGroupMinutesSet(group, sliderPreview.minutes);
                                    setSliderPreview(null);
                                  }
                                  sliderDraggingRef.current = null;
                                }} data-tool="settings"
                              />
                              <output>
                                {sliderPreview?.groupId === group.id ? sliderPreview.minutes : group.minutes} 分钟
                              </output>
                            </label>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>允许时段</span>
                              <input
                                type="time"
                                aria-label={`${group.label} 允许开始时间`}
                                className="text-input mono"
                                style={{ height: 34, fontSize: 12.5 }}
                                value={group.start}
                                onChange={(e) => apps.handleGroupWindowChange(group, 'start', e.target.value)} data-tool="settings"
                              />
                              <span style={{ color: 'var(--ink-tertiary)' }}>–</span>
                              <input
                                type="time"
                                aria-label={`${group.label} 允许结束时间`}
                                className="text-input mono"
                                style={{ height: 34, fontSize: 12.5 }}
                                value={group.end}
                                onChange={(e) => apps.handleGroupWindowChange(group, 'end', e.target.value)} data-tool="settings"
                              />
                            </div>

                            <form
                              style={{ display: 'flex', gap: 8 }}
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (apps.handleAddGroupApp(group, newGroupMemberApp)) setNewGroupMemberApp('');
                              }}
                            >
                              <input
                                className="text-input mono"
                                style={{ height: 32, fontSize: 12 }}
                                placeholder="输入进程名加入该分组，例如 discord"
                                aria-invalid={invalid?.field === 'member'}
                                aria-describedby={invalid?.field === 'member' ? 'rule-feedback' : undefined}
                                value={newGroupMemberApp}
                                onChange={(e) => setNewGroupMemberApp(e.target.value)} data-tool="settings"
                              />
                              <button type="submit" className="btn btn-sm" style={{ height: 32 }} data-tool="command">
                                <Plus size={13} />
                                加入分组
                              </button>
                              {feedback('member')}
                            </form>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {drag.isDragging && drag.dragState && createPortal(
              <div className="rule-drop-banner" role="status" aria-live="polite">
                <GripVertical size={13} />
                {drag.dragInvalid
                  ? `受保护进程无法移入此区域（${drag.dragState.protectionReason}）`
                  : drag.dragState.target?.kind === 'allowed'
                    ? `松开将 ${drag.dragState.label} 设为不限时`
                    : drag.dragState.target?.kind === 'patterns'
                      ? `松开将 ${drag.dragState.label} 加入受限清单`
                      : drag.dragState.target?.kind === 'detected'
                        ? `松开将 ${drag.dragState.label} 从原分组/清单移出`
                        : drag.dragState.target?.kind === 'new-group'
                          ? `松开用 ${drag.dragState.label} 新建应用组`
                          : drag.dragState.target?.kind === 'group'
                            ? `松开移入「${config.appGroups.find((g) => g.id === (drag.dragState?.target as { groupId: string }).groupId)?.label || '目标分组'}」`
                            : `正在拖动 ${drag.dragState.label} · 移至分组、清单或「新建应用组」后松开`}
              </div>,
              document.body,
            )}
            {!drag.isDragging && drag.dragNotice && createPortal(
              <div className="rule-drag-notice" role="alert">
                {drag.dragNotice}
              </div>,
              document.body,
            )}
          </section>
</>
  );
}
