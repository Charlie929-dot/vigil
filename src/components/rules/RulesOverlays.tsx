import { useEffect, useState } from 'react';
import { Check, Plus, X } from 'lucide-react';
import { normalizeProcessName } from '../../engine/policy';
import { GROUP_COLOR_PALETTE, isProtectedRestrictedApp, normalizeMinutesInput } from './rulesModel';
import { ModalLayer } from '../ModalLayer';
import type { RulesController } from './useRulesController';
import type { RulesFeedbackFn } from './rulesModel';

export function RulesContextMenu({ c }: { c: RulesController }) {
  const { config } = c.draft;
  const { appPlacementMap, performMoveApps } = c.apps;
  const { contextMenu, contextMenuRef, setContextMenu } = c.drag;

  useEffect(() => {
    if (!contextMenu) return;
    const menuEl = contextMenuRef.current;
    if (!menuEl) return;
    const firstEnabled = menuEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    firstEnabled?.focus();
  }, [contextMenu, contextMenuRef]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menuEl = contextMenuRef.current;
    if (!menuEl) return;
    const items = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    if (!items.length) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(currentIdx + 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const trigger = contextMenu?.triggerEl;
      setContextMenu(null);
      if (trigger && trigger.isConnected) {
        window.requestAnimationFrame(() => trigger.focus());
      }
    }
  };

  return (
    <>
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="rule-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="rule-context-head">{contextMenu.label}</div>
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'allowed' });
              setContextMenu(null);
            }} data-tool="command"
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
            }} data-tool="command"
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
                    }} data-tool="command"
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
            }} data-tool="command"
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
              }} data-tool="command"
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
  const { isRemoteManaged, draft, apps } = c;
  const { config, invalid, setInvalid } = draft;
  const { closeNewGroupModal, handleCreateGroup, newGroupSeedApps, showNewGroupForm } = apps;

  const [newGroupLabel, setNewGroupLabel] = useState('');
  const [newGroupApps, setNewGroupApps] = useState('');
  const [newGroupStart, setNewGroupStart] = useState('19:00');
  const [newGroupEnd, setNewGroupEnd] = useState('22:00');
  const [newGroupMinutes, setNewGroupMinutes] = useState('30');
  const [newGroupColor, setNewGroupColor] = useState<string>(GROUP_COLOR_PALETTE[0]);

  useEffect(() => {
    if (!newGroupSeedApps.length) return;
    setNewGroupApps((prev) => {
      const existing = prev
        .split(/[,，;；\r\n]+/)
        .map((s) => normalizeProcessName(s))
        .filter(Boolean);
      return Array.from(new Set([...existing, ...newGroupSeedApps])).join(', ');
    });
  }, [newGroupSeedApps]);

  const onSubmitNewGroup = () => {
    const created = handleCreateGroup({
      label: newGroupLabel,
      appsRaw: newGroupApps,
      start: newGroupStart,
      end: newGroupEnd,
      minutesRaw: newGroupMinutes,
      color: newGroupColor,
    });
    if (created) {
      setNewGroupLabel('');
      setNewGroupApps('');
      setNewGroupMinutes('30');
      setNewGroupColor(GROUP_COLOR_PALETTE[(config.appGroups.length + 1) % GROUP_COLOR_PALETTE.length]);
    }
  };

  return (
    <>
      {!isRemoteManaged && showNewGroupForm && (
        <ModalLayer portal label="新建应用分组" onClose={closeNewGroupModal}>
          <form
            className="modal-card rule-new-group-modal"
            onInput={() => setInvalid(undefined)}
            onSubmit={(e) => {
              e.preventDefault();
              onSubmitNewGroup();
            }} data-tool="command"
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
              <button type="button" className="icon-btn" aria-label="关闭" onClick={closeNewGroupModal} data-tool="command">
                <X size={16} />
              </button>
            </div>

            <div className="app-change-modal-body">
              <label className="rule-modal-field">
                <span>分组名称</span>
                <input
                  data-autofocus
                  className="text-input"
                  aria-label="应用分组名称"
                  placeholder="例如：游戏与娱乐、视频网站"
                  maxLength={40}
                  aria-invalid={invalid?.field === 'label'}
                  aria-describedby={invalid?.field === 'label' ? 'rule-feedback' : undefined}
                  value={newGroupLabel}
                  onChange={(e) => setNewGroupLabel(e.target.value)} data-tool="settings"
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
                  onChange={(e) => setNewGroupApps(e.target.value)} data-tool="settings"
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
                    onChange={(e) => setNewGroupStart(e.target.value)} data-tool="settings"
                  />
                  –
                  <input
                    type="time"
                    required
                    aria-label="新应用组允许结束时间"
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    value={newGroupEnd}
                    onChange={(e) => setNewGroupEnd(e.target.value)} data-tool="settings"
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
                    onChange={(e) => setNewGroupMinutes(e.target.value)}
                    onBlur={() => setNewGroupMinutes(String(normalizeMinutesInput(newGroupMinutes, 30)))} data-tool="settings"
                  />
                  分钟
                </label>
              </div>

              <div className="app-change-new-group-row">
                <span>分组标识色</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {GROUP_COLOR_PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`选择颜色 ${c}`}
                      className={`app-change-color-dot${newGroupColor === c ? ' active' : ''}`}
                      style={{ background: c }}
                      onClick={() => setNewGroupColor(c)} data-tool="command"
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="app-change-modal-foot">
              <button type="button" className="btn btn-sm btn-ghost" onClick={closeNewGroupModal} data-tool="command">
                取消
              </button>
              <button type="submit" className="btn btn-primary btn-sm" data-tool="command">
                保存应用组
              </button>
            </div>
          </form>
        </ModalLayer>
      )}
    </>
  );
}

