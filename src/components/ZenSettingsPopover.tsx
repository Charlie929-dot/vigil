import { useId, type ReactNode } from 'react';
import { Layers, Lock, Moon, Sparkles, X } from 'lucide-react';
import {
  formatAutoEnterDelay,
  ZEN_AUTO_ENTER_DELAYS,
  ZEN_LAYER_META,
  type ZenLayerId,
  type ZenLayers,
  type ZenPreferences,
} from '../engine/zenMode';
import { modalFocus } from './modalFocus';

interface ZenSettingsPopoverProps {
  prefs: ZenPreferences;
  layers: ZenLayers;
  isZen: boolean;
  skinPicker: ReactNode;
  onUpdate: (patch: Partial<ZenPreferences>) => void;
  onToggleLayer: (id: ZenLayerId) => void;
  onTriggerDemoSleep?: () => void;
  onClose: () => void;
}

export function ZenSettingsPopover({
  prefs,
  layers,
  isZen,
  skinPicker,
  onUpdate,
  onToggleLayer,
  onTriggerDemoSleep,
  onClose,
}: ZenSettingsPopoverProps) {
  const id = useId();
  const realDesktop = typeof window !== 'undefined' && Boolean(window.vigilDesktop);
  const showDevQuick = import.meta.env.DEV && !realDesktop;
  const delayOptions = showDevQuick
    ? [{ seconds: 10, label: '10 秒（演示）' }, ...ZEN_AUTO_ENTER_DELAYS]
    : ZEN_AUTO_ENTER_DELAYS;

  return (
    <div
      ref={modalFocus}
      className="ag-glass-popover ag-floating-center ag-zen-settings-popover"
      role="dialog"
      aria-modal="true"
      aria-label="专注设置"
      data-tour="zen-settings-popover"
    >
      <div className="ag-popover-head">
        <strong>专注设置</strong>
        <button
          type="button"
          className="ag-popover-close"
          data-tour="zen-settings-close"
          aria-label="关闭"
          onClick={onClose} data-tool="command"
        >
          <X size={14} />
        </button>
      </div>

      <div className="ag-zen-setting-group ag-zen-skin-row">
        {skinPicker}
      </div>

      <div className="ag-zen-setting-group" data-tour="zen-layers-section">
        <strong className="ag-setting-title ag-setting-group-head">
          <Layers size={13} aria-hidden="true" />
          <span>全屏纯净显示内容</span>
        </strong>
        {ZEN_LAYER_META.map((item) => (
          <div key={item.id} className="ag-auto-toggle is-nested">
            <div>
              <strong>{item.label}</strong>
              <small id={`${id}-layer-${item.id}`}>{item.detail}</small>
            </div>
            <input
              type="checkbox"
              className="ag-switch-input"
              checked={layers[item.id]}
              aria-label={item.label}
              aria-describedby={`${id}-layer-${item.id}`}
              onChange={() => onToggleLayer(item.id)} data-tool="settings"
            />
          </div>
        ))}
      </div>

      <div className="ag-zen-setting-group">
        <div className="ag-auto-toggle">
          <div>
            <strong className="ag-setting-title">
              <Moon size={13} aria-hidden="true" />
              <span>专注自动全屏（休眠）</span>
            </strong>
            <small id={`${id}-auto`}>
              开始专注并静置 {formatAutoEnterDelay(prefs.autoEnterDelaySec)} 后自动进入全屏
            </small>
          </div>
          <input
            type="checkbox"
            className="ag-switch-input"
            checked={prefs.autoEnter}
            aria-label="专注自动全屏"
            aria-describedby={`${id}-auto`}
            onChange={(e) => onUpdate({ autoEnter: e.target.checked })} data-tool="settings"
          />
        </div>

        {prefs.autoEnter && (
          <>
            <div className="ag-zen-delay-row" role="group" aria-label="自动进入等待时长">
              {delayOptions.map((opt) => (
                <button
                  key={opt.seconds}
                  type="button"
                  className={`ag-mini-chip ${prefs.autoEnterDelaySec === opt.seconds ? 'is-active' : ''}`}
                  aria-pressed={prefs.autoEnterDelaySec === opt.seconds}
                  onClick={() => onUpdate({ autoEnterDelaySec: opt.seconds })} data-tool="command"
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="ag-auto-toggle is-nested">
              <div>
                <strong>自动进入时开启纯净模式</strong>
                <small id={`${id}-auto-pure`}>仅保留已选图层与壁纸，点击空白处唤出控件</small>
              </div>
              <input
                type="checkbox"
                className="ag-switch-input"
                checked={prefs.autoEnterPure}
                aria-label="自动进入时开启纯净模式"
                aria-describedby={`${id}-auto-pure`}
                onChange={(e) => onUpdate({ autoEnterPure: e.target.checked })} data-tool="settings"
              />
            </div>

            <div className="ag-auto-toggle is-nested">
              <div>
                <strong>自动进入时同时锁定全屏</strong>
                <small id={`${id}-auto-lock`}>进入休眠后锁定键盘与退出，长按锁定图标 1.8 秒解锁</small>
              </div>
              <input
                type="checkbox"
                className="ag-switch-input"
                checked={prefs.autoEnterLock}
                aria-label="自动进入时同时锁定全屏"
                aria-describedby={`${id}-auto-lock`}
                onChange={(e) => onUpdate({ autoEnterLock: e.target.checked })} data-tool="settings"
              />
            </div>
          </>
        )}
      </div>

      <div className="ag-zen-setting-group">
        <div className="ag-auto-toggle">
          <div>
            <strong className="ag-setting-title">
              <Lock size={13} aria-hidden="true" />
              <span>进入全屏时默认锁定</span>
            </strong>
            <small id={`${id}-lock`}>
              {realDesktop
                ? '锁定窗口置顶与键盘操作，仅长按右上角锁定图标 1.8 秒或本轮结束自动解锁'
                : '锁定全屏内键盘操作与退出（桌面端同步锁定系统窗口置顶），仅长按右上角锁定图标 1.8 秒解锁'}
            </small>
          </div>
          <input
            type="checkbox"
            className="ag-switch-input"
            checked={prefs.lockOnEnter}
            aria-label="进入全屏时默认锁定"
            aria-describedby={`${id}-lock`}
            onChange={(e) => onUpdate({ lockOnEnter: e.target.checked })} data-tool="settings"
          />
        </div>
      </div>

      {showDevQuick && !isZen && onTriggerDemoSleep && (
        <div className="ag-zen-demo-bar">
          <span>开发预览 · 无需等待即可体验自动休眠效果</span>
          <button
            type="button"
            className="ag-mini-chip is-active"
            data-tour="zen-demo-sleep-btn"
            onClick={() => {
              onClose();
              onTriggerDemoSleep();
            }} data-tool="command"
          >
            <Sparkles size={12} aria-hidden="true" />
            立即体验休眠进入
          </button>
        </div>
      )}
    </div>
  );
}
