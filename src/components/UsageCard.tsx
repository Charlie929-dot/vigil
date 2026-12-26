import { scrollBehavior } from '../engine/motion';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Moon } from 'lucide-react';
import type { UsageScopeChip, UsageSummaryModel } from '../types';

export function ScopeRail({ scopes }: { scopes: UsageScopeChip[] }) {
  const railRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });
  const velRef = useRef(0);
  const rafRef = useRef(0);

  const syncFade = () => {
    const el = railRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };

  const scopeKey = scopes.map((s) => `${s.label}:${s.value || ''}:${s.tone || ''}`).join('|');

  useLayoutEffect(() => {
    syncFade();
  }, [scopeKey]);

  useEffect(() => {
    const onResize = () => syncFade();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const step = () => {
    const el = railRef.current;
    if (!el || velRef.current === 0) {
      rafRef.current = 0;
      return;
    }
    el.scrollLeft += velRef.current;
    syncFade();
    rafRef.current = requestAnimationFrame(step);
  };

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return stop();
    const el = railRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 2) {
      velRef.current = 0;
      return;
    }
    const r = el.getBoundingClientRect();
    const x = e.clientX - r.left;
    const edge = Math.min(44, r.width * 0.22);
    if (x < edge) {
      velRef.current = -Math.max(1.2, (1 - x / edge) * 4.2);
    } else if (x > r.width - edge) {
      velRef.current = Math.max(1.2, (1 - (r.width - x) / edge) * 4.2);
    } else {
      velRef.current = 0;
    }
    if (velRef.current && !rafRef.current) {
      rafRef.current = requestAnimationFrame(step);
    }
  };

  const stop = () => {
    velRef.current = 0;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
  };

  if (!scopes.length) return null;

  const cls = `usage-scope-rail${fade.left ? ' fade-l' : ''}${fade.right ? ' fade-r' : ''}`;
  const isScrollable = fade.left || fade.right;
  return (
    <div
      ref={railRef}
      className={cls}
      tabIndex={isScrollable ? 0 : undefined}
      role={isScrollable ? 'region' : undefined}
      aria-label={isScrollable ? '当前守护范围（左右方向键滚动）' : undefined}
      onScroll={syncFade}
      onMouseMove={onMouseMove}
      onMouseLeave={stop}
      onKeyDown={(e) => {
        const el = railRef.current;
        if (!el || el.scrollWidth <= el.clientWidth + 2) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          el.scrollBy({ left: 96, behavior: scrollBehavior() });
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          el.scrollBy({ left: -96, behavior: scrollBehavior() });
        }
      }}
      onWheel={(e) => {
        const el = railRef.current;
        if (!el || el.scrollWidth <= el.clientWidth + 2) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          el.scrollLeft += e.deltaY;
          syncFade();
        }
      }}
    >
      {scopes.map((c, i) => (
        <span key={`${c.label}-${i}`} className={`usage-scope-chip tone-${c.tone || 'study'}`}>
          {c.tone === 'grant' && <i className="usage-live-dot" aria-hidden="true" />}
          <b>{c.label}</b>
          {c.value && (
            <>
              <em>·</em>
              <span>{c.value}</span>
            </>
          )}
        </span>
      ))}
    </div>
  );
}

interface UsageCardProps {
  usage: UsageSummaryModel;
  compact?: boolean;
  hideGroupScopes?: boolean;
  onReportDone?: (item: string) => void | Promise<void>;
}

export function UsageCard({ usage, compact = false, hideGroupScopes = false, onReportDone }: UsageCardProps) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [justSent, setJustSent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reportError, setReportError] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);
  const firstTaskRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<number>(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => {
      if (usage.tasks.length > 0 && firstTaskRef.current) {
        firstTaskRef.current.focus();
      } else {
        inputRef.current?.focus();
      }
    });
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, usage.tasks.length]);

  const submitReport = async (item: string) => {
    if (submitting || !onReportDone) return;
    const clean = item.trim();
    setSubmitting(true);
    setReportError('');
    try {
      await onReportDone(clean);
      if (!mountedRef.current) return;
      setCustom('');
      setOpen(false);
      setJustSent(clean || '已汇报');
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setJustSent('');
      }, 2000);
    } catch (err) {
      if (!mountedRef.current) return;
      setReportError(err instanceof Error && err.message ? err.message : '汇报发送失败，请重试');
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const night = usage.mode === 'curfew';
  const baseSec = Math.max(0, usage.baseMinutes) * 60;
  const earnedSec = Math.max(0, usage.earnedMinutes) * 60;
  const totalSec = baseSec + earnedSec;
  const usedSec = Math.max(0, usage.usedSeconds);
  const remSec = Math.max(0, usage.remainingSeconds);
  const remText = remSec > 0 && remSec < 60 ? '<1' : String(Math.ceil(remSec / 60));
  const usedMin = usedSec > 0 && usedSec < 60 ? '<1' : String(Math.floor(usedSec / 60));
  const baseLeftSec = Math.max(0, baseSec - usedSec);
  const earnedLeftSec = Math.max(0, Math.min(earnedSec, remSec - baseLeftSec));
  const basePct = totalSec > 0 ? Math.min(100, (baseLeftSec / totalSec) * 100) : 0;
  const earnedPct = totalSec > 0 ? Math.min(100 - basePct, (earnedLeftSec / totalSec) * 100) : 0;

  const visibleScopes = hideGroupScopes
    ? usage.scopes.filter((s) => s.tone !== 'group' && !(s.tone === 'warn' && s.label !== '宽限'))
    : usage.scopes;

  return (
    <div
      ref={boxRef}
      className={`usage-summary-card${compact ? ' is-compact' : ''}${night ? ' is-curfew' : ''}`}
    >
      <div className="usage-top-row">
        <span className="usage-title-label">
          {night && <Moon size={13} />}
          {usage.label}
        </span>
        {usage.curfew && <span className="usage-curfew-pill">{usage.curfew}</span>}
      </div>

      {night ? (
        <div className="usage-night-hint">夜间休息时段，受限应用与网页已暂停（学习与联络站点始终放行）</div>
      ) : (
        <>
          <div className="usage-hero-row">
            <div className="usage-hero-num">
              <strong className="mono">{remText}</strong>
              <span>分钟</span>
              {usage.mode !== 'normal' && <em className="usage-live-badge">进行中</em>}
            </div>
            {onReportDone && (
              <button
                type="button"
                className={`usage-report-btn${justSent ? ' is-sent' : ''}${reportError ? ' is-error' : ''}`}
                aria-expanded={open}
                disabled={submitting}
                onClick={(e) => {
                  e.stopPropagation();
                  setReportError('');
                  setOpen((v) => !v);
                }}
              >
                <Check size={13} />
                {submitting ? '汇报中…' : justSent ? '已汇报' : '汇报完成'}
              </button>
            )}
          </div>

          {open && onReportDone && (
            <div
              className="usage-report-pop"
              role="dialog"
              aria-label="汇报完成任务"
              onClick={(e) => e.stopPropagation()}
            >
              {usage.tasks.length > 0 && (
                <div className="usage-report-list">
                  {usage.tasks.map((task, i) => (
                    <button
                      key={`${task}-${i}`}
                      ref={i === 0 ? firstTaskRef : undefined}
                      type="button"
                      className="usage-report-item"
                      disabled={submitting}
                      onClick={() => void submitReport(task)}
                    >
                      <Check size={12} />
                      <span>{task}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="usage-report-input-row">
                <input
                  ref={inputRef}
                  className="text-input"
                  aria-label="已完成事项"
                  value={custom}
                  maxLength={80}
                  disabled={submitting}
                  placeholder={
                    usage.tasks.length
                      ? '或输入其他已完成事项…'
                      : '完成了哪项任务？如 MOOC 1+2'
                  }
                  onChange={(e) => {
                    setCustom(e.target.value);
                    if (reportError) setReportError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitReport(custom);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={submitting}
                  onClick={() => void submitReport(custom)}
                >
                  {submitting ? '发送中…' : custom.trim() ? '发送' : '一键汇报'}
                </button>
              </div>
              {reportError && (
                <div className="usage-report-error" role="alert">
                  {reportError}
                </div>
              )}
            </div>
          )}

          <div
            className="usage-seg-bar"
            role="progressbar"
            aria-label={usage.label}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, Math.round(totalSec / 60))}
            aria-valuenow={remSec > 0 ? Math.ceil(remSec / 60) : 0}
          >
            {basePct > 0 && <span className="seg-base" style={{ width: `${basePct}%` }} />}
            {earnedPct > 0 && <span className="seg-earned" style={{ width: `${earnedPct}%` }} />}
          </div>

          <div className="usage-meta-row">
            <div className="usage-src-list">
              {totalSec === 0 ? (
                <span>完成任务可向助手申请奖励时间</span>
              ) : (
                <>
                  {usage.baseMinutes > 0 && <span className="dot-base">基础 {usage.baseMinutes}</span>}
                  {usage.earnedMinutes > 0 && (
                    <span className="dot-earned">奖励 +{usage.earnedMinutes}</span>
                  )}
                  {usedSec > 0 && <span className="usage-used-txt">已用 {usedMin} 分</span>}
                </>
              )}
            </div>
            {usage.earnedBy && (
              <span className="usage-earned-by" title={usage.earnedBy}>
                来源：{usage.earnedBy}
              </span>
            )}
          </div>
        </>
      )}

      {visibleScopes.length > 0 && <ScopeRail scopes={visibleScopes} />}
    </div>
  );
}
