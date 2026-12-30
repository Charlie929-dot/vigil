import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ChevronUp, Clock, Timer } from 'lucide-react';
import type { WarningBannerPayload } from '../types';
import { captionInset, warningLineHeight } from '../engine/overlayLayout';
import '../styles/guardianReview.css';

type ResizeWarningDims = { width: number; height: number };
type ResizeWarningFn = (dims: ResizeWarningDims) => void;

const REST_WINDOW_HEIGHT = 56;
const MIN_REST_WIDTH = 300;
const MAX_REST_WIDTH = 580;
const MIN_EXPANDED_WIDTH = 380;
const MAX_EXPANDED_WIDTH = 540;

function sendWarningResize(dims: ResizeWarningDims): void {
  const api = window.vigilDesktop as
    | (NonNullable<typeof window.vigilDesktop> & { resizeWarning?: ResizeWarningFn })
    | undefined;
  api?.resizeWarning?.(dims);
}

function getMaxRestWidth(): number {
  const avail = typeof window !== 'undefined' && window.screen?.availWidth ? window.screen.availWidth : 1280;
  return Math.min(MAX_REST_WIDTH, Math.max(MIN_REST_WIDTH, avail - 32));
}

export function NativeWarningPill({ folded: foldedProp }: { folded?: boolean }) {
  const [data, setData] = useState<WarningBannerPayload>({
    kind: 'warning',
    targetName: '应用',
    secondsLeft: 30,
    detail: '今日剩余额度即将用完',
  });
  const [expanded, setExpanded] = useState(false);
  const [ipcFolded, setIpcFolded] = useState(false);
  const [marquee, setMarquee] = useState({ active: false, distancePx: 0, durationSec: 6 });

  const cardRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const lastSentRef = useRef<{ width: number; height: number } | null>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const [seconds, setSeconds] = useState(data.secondsLeft);
  const isUrgent = seconds > 0 && seconds <= 10;

  const requestResize = useCallback((rawWidth: number, rawHeight: number) => {
    const width = Math.max(260, Math.round(rawWidth));
    const height = Math.max(48, Math.round(rawHeight));
    const prev = lastSentRef.current;
    if (prev && prev.width === width && prev.height === height) {
      return;
    }
    lastSentRef.current = { width, height };
    sendWarningResize({ width, height });
  }, []);

  useEffect(() => {
    const isStandaloneRoute = window.location.hash.startsWith('#/warning');
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    if (isStandaloneRoute) {
      document.documentElement.style.background = 'transparent';
      document.body.style.background = 'transparent';
    }
    let frame = 0;
    let current: WarningBannerPayload | undefined;
    let deadline = 0;
    let total = 0;
    let displayed = -1;
    const tick = () => {
      const remaining = Math.max(0, deadline - performance.now());
      const next = Math.ceil(remaining / 1000);
      if (next !== displayed) {
        displayed = next;
        setSeconds(next);
      }
      if (fillRef.current) {
        fillRef.current.style.transform = `scaleX(${remaining / total})`;
      }
      if (remaining > 0) frame = requestAnimationFrame(tick);
    };
    const sync = (payload: WarningBannerPayload) => {
      const now = performance.now();
      const duration = Math.max(0, payload.secondsLeft * 1000);
      const reset = !current || current.kind !== payload.kind || current.targetName !== payload.targetName
        || current.detail !== payload.detail || payload.secondsLeft > current.secondsLeft;
      if (reset) {
        total = Math.max(1, duration);
        deadline = now + duration;
      } else {
        // 重复的整秒回执不能把已经走过的进度拨回去。
        deadline = Math.min(deadline, now + duration);
      }
      current = payload;
      setData(payload);
      cancelAnimationFrame(frame);
      tick();
    };
    const clearSession = () => {
      if (document.hidden) {
        current = undefined;
        cancelAnimationFrame(frame);
      }
    };
    if (window.vigilDesktop) document.addEventListener('visibilitychange', clearSession);
    const unsub = window.vigilDesktop?.onWarningData(sync);
    if (!window.vigilDesktop) sync(data);
    const unsubFold = window.vigilDesktop?.onWarningFold?.((nextFolded) => setIpcFolded(Boolean(nextFolded)));
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', clearSession);
      unsub?.();
      unsubFold?.();
      if (isStandaloneRoute) {
        document.documentElement.style.background = prevHtmlBg;
        document.body.style.background = prevBodyBg;
      }
    };
  }, []);

  useEffect(() => {
    const reset = () => {
      if (document.hidden) setExpanded(false);
    };
    document.addEventListener('visibilitychange', reset);
    return () => document.removeEventListener('visibilitychange', reset);
  }, []);

  const measureAndSync = useCallback(() => {
    const maxRestW = getMaxRestWidth();
    if (!expanded) {
      const trackWidth = trackRef.current?.scrollWidth ?? 0;
      const chromePx = 114;
      const desiredWidth = Math.min(maxRestW, Math.max(MIN_REST_WIDTH, Math.ceil(trackWidth + chromePx)));
      requestResize(desiredWidth, REST_WINDOW_HEIGHT);

      const viewportWidth = viewportRef.current?.clientWidth ?? 0;
      if (viewportWidth > 0 && trackWidth > viewportWidth + 4) {
        const distancePx = Math.ceil(trackWidth - viewportWidth + 14);
        const durationSec = Math.max(4.5, Math.min(18, Number(((distancePx + 42) / 34).toFixed(2))));
        setMarquee((prev) =>
          prev.active && prev.distancePx === distancePx && prev.durationSec === durationSec
            ? prev
            : { active: true, distancePx, durationSec },
        );
      } else {
        setMarquee((prev) => (prev.active ? { active: false, distancePx: 0, durationSec: 6 } : prev));
      }
      return;
    }

    const textLen = `${data.targetName} ${data.detail}`.length;
    const expandedCap = Math.min(MAX_EXPANDED_WIDTH, maxRestW);
    const expandedWidth = Math.min(expandedCap, Math.max(MIN_EXPANDED_WIDTH, Math.min(expandedCap, 320 + textLen * 4)));
    const measuredH = cardRef.current ? Math.ceil(cardRef.current.getBoundingClientRect().height) : 124;
    const desiredHeight = Math.max(108, measuredH + 22);
    requestResize(expandedWidth, desiredHeight);
  }, [data.detail, data.targetName, expanded, requestResize]);

  useLayoutEffect(() => {
    measureAndSync();
    const raf = window.requestAnimationFrame(() => measureAndSync());
    return () => window.cancelAnimationFrame(raf);
  }, [measureAndSync]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const el = cardRef.current;
    if (!el) return;
    const obs = new ResizeObserver(() => {
      measureAndSync();
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [measureAndSync]);

  const isFolded = !expanded && Boolean(foldedProp ?? ipcFolded);
  const accentColor = isUrgent ? 'var(--crimson)' : data.kind === 'grace' ? 'var(--accent)' : 'var(--vermilion)';
  const trackStyle = marquee.active
    ? ({
        '--marquee-distance': `-${marquee.distancePx}px`,
        '--marquee-duration': `${marquee.durationSec}s`,
      } as CSSProperties)
    : undefined;

  return (
    <div
      className="native-warning-root"
      style={{ top: captionInset, '--warning-line-height': `${warningLineHeight}px` } as CSSProperties}
    >
      <div
        ref={cardRef}
        tabIndex={0}
        role={expanded ? 'region' : 'button'}
        aria-label={`${data.targetName} 倒计时提醒，剩余 ${seconds} 秒`}
        className={`native-warning-pill${expanded ? ' is-expanded' : ''}${isFolded ? ' is-folded' : ''}${data.kind === 'grace' ? ' is-grace' : ''}${isUrgent ? ' is-urgent' : ''}`}
        aria-expanded={expanded}
        title={expanded ? undefined : '点击展开倒计时提醒'}
        onClick={() => setExpanded(true)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setExpanded(false);
          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            setExpanded(true);
          }
        }} data-tool="command"
      >
        <div className="native-warning-progress" aria-hidden="true">
          <div className="native-warning-progress-fill" ref={fillRef} />
        </div>

        {!expanded ? (
          <div className="native-warning-compact-row">
            {data.kind === 'grace' ? (
              <Timer size={15} style={{ color: accentColor, flexShrink: 0 }} />
            ) : (
              <Clock size={15} style={{ color: accentColor, flexShrink: 0 }} />
            )}
            <div ref={viewportRef} className="native-warning-marquee-viewport">
              <span
                ref={trackRef}
                className={`native-warning-marquee-track${marquee.active ? ' is-marquee' : ''}`}
                style={trackStyle}
              >
                <strong>{data.targetName}</strong> · {data.detail}
              </span>
            </div>
            <span className="mono native-warning-countdown" style={{ color: accentColor }}>
              {seconds}s
            </span>
          </div>
        ) : (
          <div className="native-warning-detail-card">
            <div className="native-warning-detail-head">
              <div className="native-warning-detail-title">
                {data.kind === 'grace' ? (
                  <Timer size={15} style={{ color: accentColor, flexShrink: 0, marginTop: 2 }} />
                ) : (
                  <Clock size={15} style={{ color: accentColor, flexShrink: 0, marginTop: 2 }} />
                )}
                <strong>{data.targetName}</strong>
              </div>
              <span className="mono native-warning-countdown-badge" style={{ color: accentColor }}>
                {seconds}s
              </span>
            </div>

            <div className="native-warning-detail-body">{data.detail}</div>

            <div className="native-warning-controls">
              <button
                type="button"
                className="native-warning-ctrl-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(false);
                }} data-tool="command"
              >
                <ChevronUp size={12} />
                收起详情
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
