import { createPortal } from 'react-dom';
import { Check, GripVertical, Plus, X } from 'lucide-react';
import { normalizeProcessName } from '../../engine/policy';
import { isProtectedRestrictedApp } from './rulesModel';
import type { RulesController } from './useRulesController';
import type { RulesFeedbackFn } from './rulesModel';

export function RulesContextMenu({ c }: { c: RulesController }) {
  const {
    appPlacementMap,
    config,
    contextMenu,
    contextMenuRef,
    performMoveApps,
    setContextMenu,
  } = c;
  return (
    <>
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="rule-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="rule-context-head">{contextMenu.label}</div>
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'allowed' });
              setContextMenu(null);
            }}
          >
            <span>设为不限时（白名单）</span>
            {contextMenu.apps.length === 1 &&
              appPlacementMap.get(contextMenu.apps[0])?.kind === 'allowed' && <Check size={13} />}
          </button>
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            disabled={contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp)}
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'patterns' });
              setContextMenu(null);
            }}
          >
            <span>加入受限清单（黑名单）</span>
            {contextMenu.apps.length === 1 &&
              appPlacementMap.get(contextMenu.apps[0])?.kind === 'patterns' && <Check size={13} />}
          </button>

          {config.appGroups.length > 0 && (
            <>
              <div className="rule-context-sep" />
              <div className="rule-context-label">移入应用组</div>
              {config.appGroups.map((g) => {
                const alreadyIn =
                  contextMenu.apps.length === 1 &&
                  g.apps.some((a) => normalizeProcessName(a) === contextMenu.apps[0]);
                const allProt = contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp);
                return (
                  <button
                    key={g.id}
                    type="button"
                    role="menuitem"
                    className="rule-context-item"
                    disabled={allProt}
                    onClick={() => {
                      performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'group', groupId: g.id });
                      setContextMenu(null);
                    }}
                  >
                    <span className="rule-context-item-main">
                      <span className="group-swatch" style={{ background: g.color }} />
                      {g.label}
                    </span>
                    {alreadyIn && <Check size={13} />}
                  </button>
                );
              })}
            </>
          )}

          <div className="rule-context-sep" />
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            disabled={contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp)}
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'new-group' });
              setContextMenu(null);
            }}
          >
            <span className="rule-context-item-main">
              <Plus size={13} />
              新建应用组并加入
            </span>
          </button>
          {(contextMenu.origin.kind !== 'detected' ||
            contextMenu.apps.some((a) => appPlacementMap.has(a))) && (
            <button
              type="button"
              role="menuitem"
              className="rule-context-item is-danger"
              onClick={() => {
                performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'detected' });
                setContextMenu(null);
              }}
            >
              <span className="rule-context-item-main">
                <X size={13} />
                从当前分组/清单移出
              </span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function RulesNewGroupModal({ c, feedback }: { c: RulesController; feedback: RulesFeedbackFn }) {
  const {
    handleCreateGroup,
    invalid,
    isRemoteManaged,
    newGroupApps,
    newGroupColor,
    newGroupEnd,
    newGroupLabel,
    newGroupMinutes,
    newGroupStart,
    setNewGroupApps,
    setNewGroupColor,
    setNewGroupEnd,
    setNewGroupLabel,
    setNewGroupMinutes,
    setNewGroupStart,
    setShowNewGroupForm,
    showNewGroupForm,
  } = c;
  return (
    <>
      {!isRemoteManaged && showNewGroupForm && createPortal(
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="新建应用分组"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowNewGroupForm(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) setShowNewGroupForm(false);
          }}
        >
          <form
            className="modal-card rule-new-group-modal"
            onSubmit={(e) => {
              e.preventDefault();
              handleCreateGroup();
            }}
          >
            <div className="app-change-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="app-change-modal-icon">
                  <Plus size={18} />
                </span>
                <div>
                  <h3 style={{ margin: 0, fontSize: 16 }}>新建应用管控分组</h3>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                    为一组娱乐或社交应用统一设定允许时段与每日共享额度
                  </div>
                </div>
              </div>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => setShowNewGroupForm(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="app-change-modal-body">
              <label className="rule-modal-field">
                <span>分组名称</span>
                <input
                  autoFocus
                  className="text-input"
                  aria-label="应用分组名称"
                  placeholder="例如：游戏与娱乐、视频网站"
                  maxLength={40}
                  aria-invalid={invalid?.field === 'label'}
                  aria-describedby={invalid?.field === 'label' ? 'rule-feedback' : undefined}
                  value={newGroupLabel}
                  onChange={(e) => setNewGroupLabel(e.target.value)}
                />
                {feedback('label')}
              </label>

              <label className="rule-modal-field">
                <span>包含的应用进程名（逗号分隔）</span>
                <input
                  className="text-input mono"
                  aria-label="应用分组进程名列表"
                  placeholder="例如：steam, wechat, bilibili"
                  aria-invalid={invalid?.field === 'members'}
                  aria-describedby={invalid?.field === 'members' ? 'rule-feedback' : undefined}
                  value={newGroupApps}
                  onChange={(e) => setNewGroupApps(e.target.value)}
                />
                {feedback('members')}
              </label>

              <div className="app-change-new-group-row">
                <label>
                  允许时段
                  <input
                    type="time"
                    required
                    aria-label="新应用组允许开始时间"
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    value={newGroupStart}
                    onChange={(e) => setNewGroupStart(e.target.value)}
                  />
                  –
                  <input
                    type="time"
                    required
                    aria-label="新应用组允许结束时间"
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    value={newGroupEnd}
                    onChange={(e) => setNewGroupEnd(e.target.value)}
                  />
                </label>
                <label>
                  每日上限
                  <input
                    type="number"
                    min={0}
                    max={1440}
                    aria-label="新应用组每日上限分钟数"
                    className="text-input mono"
                    style={{ width: 78, height: 34, fontSize: 12.5 }}
                    value={newGroupMinutes}
                    onChange={(e) => setNewGroupMinutes(Number(e.target.value))}
                  />
                  分钟
                </label>
              </div>

              <div className="app-change-new-group-row">
                <span>分组标识色</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {['#2B6E5C', '#C85A32', '#4E6B8A', '#7D5A8B', '#8E7340', '#B03A3A'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`选择颜色 ${c}`}
                      className={`app-change-color-dot${newGroupColor === c ? ' active' : ''}`}
                      style={{ background: c }}
                      onClick={() => setNewGroupColor(c)}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="app-change-modal-foot">
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowNewGroupForm(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary btn-sm">
                保存应用组
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}
    </>
  );
}

export function RulesDragGhost({ c }: { c: RulesController }) {
  const {
    dragInvalid,
    dragState,
    ghostRef,
  } = c;
  return (
    <>
      {dragState && createPortal(
        <div
          ref={ghostRef}
          className="rule-drag-ghost"
          style={{ transform: 'translate3d(-9999px, -9999px, 0)' }}
          data-invalid={dragInvalid ? 'true' : undefined}
          aria-hidden="true"
        >
          <GripVertical size={13} />
          <span>{dragState.label}</span>
          {dragState.apps.length > 1 && (
            <span className="rule-ghost-count">{dragState.apps.length}</span>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

