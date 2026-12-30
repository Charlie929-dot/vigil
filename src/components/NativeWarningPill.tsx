import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ArrowLeftToLine, ArrowRightToLine, Clock, EyeOff, MoveHorizontal, Pin, Timer } from 'lucide-react';
import type { WarningBannerPayload } from '../types';
import { captionInset } from '../engine/overlayLayout';
import '../styles/guardianReview.css';

type WarningEdge = 'center' | 'left' | 'right';
type ResizeWarningDims = { width: number; height: number; edge?: WarningEdge };
type ResizeWarningFn = (dims: ResizeWarningDims) => void;

const REST_WINDOW_HEIGHT = 56;
const MIN_REST_WIDTH = 300;
const MAX_REST_WIDTH = 580;
const MIN_EXPANDED_WIDTH = 380;
const MAX_EXPANDED_WIDTH = 540;
const LEAVE_DEBOUNCE_MS = 180;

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

export function NativeWarningPill() {
  const [data, setData] = useState<WarningBannerPayload>({
    kind: 'warning',
    targetName: '应用',
    secondsLeft: 30,
    detail: '今日剩余额度即将用完',
  });
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [edge, setEdge] = useState<WarningEdge>('center');
  const [ghostOnHover, setGhostOnHover] = useState(false);
  const [marquee, setMarquee] = useState({ active: false, distancePx: 0, durationSec: 6 });

  const cardRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const lastSentRef = useRef<{ width: number; height: number; edge: WarningEdge } | null>(null);
  const sessionKeyRef = useRef('');
  const maxSecondsRef = useRef(30);

  const sessionKey = `${data.kind}:${data.targetName}`;
  if (sessionKeyRef.current !== sessionKey) {
    sessionKeyRef.current = sessionKey;
    maxSecondsRef.current = Math.max(1, data.secondsLeft);
  } else if (data.secondsLeft > maxSecondsRef.current) {
    maxSecondsRef.current = data.secondsLeft;
  }

  const expanded = pinned || (hovered && !ghostOnHover);
  const isUrgent = data.secondsLeft > 0 && data.secondsLeft <= 10;
  const progressPct = Math.max(0, Math.min(100, (data.secondsLeft / Math.max(1, maxSecondsRef.current)) * 100));

  const requestResize = useCallback((rawWidth: number, rawHeight: number, targetEdge: WarningEdge) => {
    const width = Math.max(260, Math.round(rawWidth));
    const height = Math.max(48, Math.round(rawHeight));
    const prev = lastSentRef.current;
    if (prev && prev.width === width && prev.height === height && prev.edge === targetEdge) {
      return;
    }
    lastSentRef.current = { width, height, edge: targetEdge };
    sendWarningResize({ width, height, edge: targetEdge });
  }, []);

  useEffect(() => {
    const isStandaloneRoute = window.location.hash.startsWith('#/warning');
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    if (isStandaloneRoute) {
      document.documentElement.style.background = 'transparent';
      document.body.style.background = 'transparent';
    }
    const unsub = window.vigilDesktop?.onWarningData((payload) => setData(payload));
    return () => {
      unsub?.();
      if (isStandaloneRoute) {
        document.documentElement.style.background = prevHtmlBg;
        document.body.style.background = prevBodyBg;
      }
    };
  }, []);

  useEffect(
    () => () => {
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
    },
    [],
  );

  const measureAndSync = useCallback(() => {
    const maxRestW = getMaxRestWidth();
    if (!expanded) {
      const trackWidth = trackRef.current?.scrollWidth ?? 0;
      const chromePx = ghostOnHover ? 132 : 114;
      const desiredWidth = Math.min(maxRestW, Math.max(MIN_REST_WIDTH, Math.ceil(trackWidth + chromePx)));
      requestResize(desiredWidth, REST_WINDOW_HEIGHT, edge);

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
    requestResize(expandedWidth, desiredHeight, edge);
  }, [ghostOnHover, data.detail, data.targetName, edge, expanded, requestResize]);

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

  const handleMouseEnter = () => {
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setHovered(true);
  };

  const handleMouseLeave = () => {
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
    }
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setHovered(false);
    }, LEAVE_DEBOUNCE_MS);
  };

  const accentColor = isUrgent ? 'var(--crimson)' : data.kind === 'grace' ? 'var(--accent)' : 'var(--vermilion)';
  const trackStyle = marquee.active
    ? ({
        '--marquee-distance': `-${marquee.distancePx}px`,
        '--marquee-duration': `${marquee.durationSec}s`,
      } as CSSProperties)
    : undefined;

  return (
    <div className={`native-warning-root is-edge-${edge}`} style={{ top: captionInset }}>
      <div
        ref={cardRef}
        tabIndex={0}
        role="region"
        aria-label={`${data.targetName} 倒计时提醒，剩余 ${data.secondsLeft} 秒`}
        className={`native-warning-pill${expanded ? ' is-expanded' : ''}${data.kind === 'grace' ? ' is-grace' : ''}${ghostOnHover ? ' is-ghost' : ''}${isUrgent ? ' is-urgent' : ''}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={() => setPinned(true)}
        onBlur={(e) => {
          if (!cardRef.current?.contains(e.relatedTarget as Node | null)) {
            setPinned(false);
          }
        }}
        onClick={() => {
          if (!expanded) setPinned(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && pinned) {
            e.preventDefault();
            setPinned(false);
            setHovered(false);
          }
        }} data-tool="command"
      >
        <div className="native-warning-progress" aria-hidden="true">
          <div className="native-warning-progress-fill" style={{ width: `${progressPct}%` }} />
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
            {ghostOnHover && (
              <span className="native-warning-avoid-dot" title="悬停淡化已开启（点击固定展开）" />
            )}
            <span className="mono native-warning-countdown" style={{ color: accentColor }}>
              {data.secondsLeft}s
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
                {data.secondsLeft}s
              </span>
            </div>

            <div className="native-warning-detail-body">{data.detail}</div>

            <div className="native-warning-controls">
              <div className="native-warning-edge-group" role="group" aria-label="贴边位置">
                <button
                  type="button"
                  className={`native-warning-ctrl-btn${edge === 'left' ? ' is-active' : ''}`}
                  aria-pressed={edge === 'left'}
                  title="滑到左上角"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEdge('left');
                  }} data-tool="command"
                >
                  <ArrowLeftToLine size={12} />
                  <span>左</span>
                </button>
                <button
                  type="button"
                  className={`native-warning-ctrl-btn${edge === 'center' ? ' is-active' : ''}`}
                  aria-pressed={edge === 'center'}
                  title="回到顶部居中"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEdge('center');
                  }} data-tool="command"
                >
                  <MoveHorizontal size={12} />
                  <span>中</span>
                </button>
                <button
                  type="button"
                  className={`native-warning-ctrl-btn${edge === 'right' ? ' is-active' : ''}`}
                  aria-pressed={edge === 'right'}
                  title="滑到右上角"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEdge('right');
                  }} data-tool="command"
                >
                  <ArrowRightToLine size={12} />
                  <span>右</span>
                </button>
              </div>

              <div className="native-warning-edge-group">
                <button
                  type="button"
                  className={`native-warning-ctrl-btn${pinned ? ' is-active' : ''}`}
                  aria-pressed={pinned}
                  title={pinned ? '取消固定展开' : '固定展开详情'}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPinned((prev) => !prev);
                  }} data-tool="command"
                >
                  <Pin size={12} />
                  <span>{pinned ? '已固定' : '固定'}</span>
                </button>
                <button
                  type="button"
                  className={`native-warning-ctrl-btn is-avoid${ghostOnHover ? ' is-active' : ''}`}
                  aria-pressed={ghostOnHover}
                  title="开启后鼠标移入时自动淡化不遮挡内容，点击仍可固定展开"
                  onClick={(e) => {
                    e.stopPropagation();
                    setGhostOnHover((prev) => !prev);
                  }} data-tool="command"
                >
                  <EyeOff size={12} />
                  <span>{ghostOnHover ? '淡化中' : '淡化'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
