import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PackageMinus, PackagePlus, SlidersHorizontal, X } from 'lucide-react';
import { captionInset } from '../engine/overlayLayout';
import type { AppChangeToastPayload } from '../types';
import '../styles/guardianReview.css';

const AUTO_DISMISS_MS = 12_000;
const TICK_MS = 100;

export function NativeAppChangeToast({
  initialPayload,
  onInAppAction,
}: {
  initialPayload?: AppChangeToastPayload;
  onInAppAction?: (action: 'edit' | 'dismiss' | 'later') => void;
}) {
  const [payload, setPayload] = useState<AppChangeToastPayload | null>(initialPayload ?? null);
  const [hovered, setHovered] = useState(false);
  const [remainingMs, setRemainingMs] = useState(AUTO_DISMISS_MS);
  const cardRef = useRef<HTMLDivElement>(null);

  const act = useCallback(
    (action: 'edit' | 'dismiss' | 'later') => {
      if (onInAppAction) {
        onInAppAction(action);
        return;
      }
      void window.vigilDesktop?.appChangeToastAction?.(action);
    },
    [onInAppAction],
  );

  useEffect(() => {
    if (initialPayload) {
      setPayload(initialPayload);
      setRemainingMs(AUTO_DISMISS_MS);
    }
  }, [initialPayload]);

  useEffect(() => {
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    if (!onInAppAction) {
      document.documentElement.style.background = 'transparent';
      document.body.style.background = 'transparent';
    }
    const unsub = window.vigilDesktop?.onAppChangeToastData?.((next) => {
      setPayload(next);
      setRemainingMs(AUTO_DISMISS_MS);
    });
    return () => {
      unsub?.();
      if (!onInAppAction) {
        document.documentElement.style.background = prevHtmlBg;
        document.body.style.background = prevBodyBg;
      }
    };
  }, [onInAppAction]);

  useEffect(() => {
    if (!payload || payload.events.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        act('later');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [payload, act]);

  useEffect(() => {
    if (!payload || payload.events.length === 0 || hovered) return;
    const id = window.setInterval(() => {
      setRemainingMs((prev) => {
        if (prev <= TICK_MS) {
          act('later');
          return 0;
        }
        return prev - TICK_MS;
      });
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [payload, hovered, act]);

  useLayoutEffect(() => {
    if (onInAppAction || !cardRef.current || !window.vigilDesktop?.resizeAppChangeToast) return;
    const syncSize = () => {
      if (!cardRef.current) return;
      const rect = cardRef.current.getBoundingClientRect();
      window.vigilDesktop?.resizeAppChangeToast?.({
        width: Math.ceil(Math.max(340, rect.width + 16)),
        height: Math.ceil(Math.max(118, rect.height + 16)),
      });
    };
    syncSize();
    const obs = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    obs?.observe(cardRef.current);
    return () => obs?.disconnect();
  }, [payload, onInAppAction]);

  if (!payload || payload.events.length === 0) return null;

  const installedCount = payload.events.filter((e) => e.kind === 'installed').length;
  const uninstalledCount = payload.events.filter((e) => e.kind === 'uninstalled').length;
  const title =
    installedCount > 0 && uninstalledCount > 0
      ? `检测到 ${installedCount} 个安装、${uninstalledCount} 个卸载`
      : installedCount > 0
        ? `检测到新安装应用${installedCount > 1 ? ` (${installedCount})` : ''}`
        : `检测到应用已卸载${uninstalledCount > 1 ? ` (${uninstalledCount})` : ''}`;

  const visibleEvents = payload.events.slice(0, 3);
  const extraCount = Math.max(0, payload.events.length - visibleEvents.length);
  const progressPct = Math.max(0, Math.min(100, (remainingMs / AUTO_DISMISS_MS) * 100));

  return (
    <div
      className="native-app-change-toast-root"
      style={onInAppAction ? undefined : { paddingTop: captionInset + 6 }}
      onMouseEnter={() => {
        setHovered(true);
        window.vigilDesktop?.setAppChangeToastHover?.(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        window.vigilDesktop?.setAppChangeToastHover?.(false);
      }}
    >
      <div className="native-app-change-toast" ref={cardRef} role="status" aria-live="polite">
        <div className="app-change-toast-head">
          <span className={`app-change-toast-icon ${uninstalledCount > 0 && installedCount === 0 ? 'is-uninstalled' : ''}`}>
            {uninstalledCount > 0 && installedCount === 0 ? <PackageMinus size={15} /> : <PackagePlus size={15} />}
          </span>
          <strong className="app-change-toast-title">{title}</strong>
          <button
            type="button"
            className="app-change-toast-close"
            aria-label="稍后提醒"
            title="稍后提醒（Esc）"
            onClick={() => act('later')} data-tool="command"
          >
            <X size={14} />
          </button>
        </div>

        <ul className="app-change-toast-list">
          {visibleEvents.map((ev) => {
            const matched = payload.matchedRuleSummary[ev.process];
            return (
              <li key={ev.id} className="app-change-toast-item">
                <span className={`app-change-badge ${ev.kind === 'installed' ? 'is-in' : 'is-out'}`}>
                  {ev.kind === 'installed' ? '+' : '−'}
                </span>
                <div className="app-change-toast-meta">
                  <span className="app-change-toast-name" title={`${ev.label} (${ev.process})`}>
                    {ev.label}
                  </span>
                  {matched && matched.length > 0 && (
                    <span className="app-change-toast-rule">已关联：{matched.join('、')}</span>
                  )}
                </div>
              </li>
            );
          })}
          {extraCount > 0 && (
            <li className="app-change-toast-more">另有 {extraCount} 个应用变动…</li>
          )}
        </ul>

        <div className="app-change-toast-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => act('edit')} data-tool="command">
            <SlidersHorizontal size={13} />
            编辑规则组
          </button>
          <button type="button" className="btn btn-sm" onClick={() => act('later')} data-tool="command">
            稍后提醒
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => act('dismiss')} data-tool="command">
            永久忽略
          </button>
        </div>

        <div className="app-change-toast-progress" aria-hidden="true">
          <div className="app-change-toast-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </div>
    </div>
  );
}
