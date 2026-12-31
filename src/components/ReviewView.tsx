import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { AUDIT_FILTER_OPTIONS, filterAuditEntries, type AuditFilter } from '../engine/reviewFilter';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BarChart3, Copy, ShieldCheck, Target, X } from 'lucide-react';
import type { AuditEntry, FocusSessionRecord, PolicyConfig, ServerStats } from '../types';
import type { GoalState } from '../engine/goals';
import {
  aggregateGoalFocusBreakdown,
  buildDayFocusEntries,
  formatFocusVerbose,
} from '../engine/focusLedger';
import { copyBrowserText } from '../engine/tourFrame';
import { AppUsage } from './AppUsage';
import '../styles/guardianReview.css';

const localDate = new Intl.DateTimeFormat('sv-SE');
const auditTime = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });

function formatAuditDate(timestamp: number, formatter: Intl.DateTimeFormat): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? '时间未知' : formatter.format(date);
}

interface ReviewViewProps {
  runtime: import('../types').DesktopRuntimeStatus;
  config: PolicyConfig;
  sessions: FocusSessionRecord[];
  goalsState?: GoalState;
  liveGoalTotals?: Map<string, number>;
  auditLog: AuditEntry[];
  stats: ServerStats;
  nowMs?: number;
}

function isoDateOffset(daysBack: number, base: Date = new Date()): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  d.setDate(d.getDate() - daysBack);
  return localDate.format(d);
}

const SESSION_PREVIEW_LIMIT = 6;
const AUDIT_PAGE_SIZE = 30;

function formatAuditDayHeader(ts: number, key: string, todayKey: string, yestKey: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return key;
  if (key === todayKey) return '今天';
  if (key === yestKey) return '昨天';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function ReviewView({ config, sessions, goalsState, auditLog, stats, runtime, nowMs }: ReviewViewProps) {
  const [showSignatures, setShowSignatures] = useState(false);
  const [goalRange, setGoalRange] = useState<'7d' | '28d' | 'all'>('7d');
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [day, selectDay] = useState('');
  const [expanded, setExpanded] = useState(false);
  function setDay(date: string) {
    selectDay(date);
    setExpanded(false);
  }
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [auditLimit, setAuditLimit] = useState(AUDIT_PAGE_SIZE);
  const [sigCopy, setSigCopy] = useState<{ id: string; ok: boolean }>();
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const baseNow = nowMs ?? Date.now();
  const dayKey = isoDateOffset(0, new Date(baseNow));
  const yestKey = isoDateOffset(1, new Date(baseNow));

  const sessionsByDay = useMemo(() => {
    const days = new Map<string, FocusSessionRecord[]>();
    for (const session of sessions) {
      const records = days.get(session.date);
      if (records) records.push(session);
      else days.set(session.date, [session]);
    }
    return days;
  }, [sessions]);

  const weekData = useMemo(() => {
    const base = new Date(`${dayKey}T12:00`);
    return Array.from({ length: 7 }, (_, i) => {
      const daysBack = 6 - i;
      const dateStr = isoDateOffset(daysBack, base);
      const daySessions = sessionsByDay.get(dateStr) ?? [];
      const mins = daySessions.reduce((acc, s) => acc + s.minutes, 0);
      const label =
        daysBack === 0 ? '今天' : `${Number(dateStr.slice(5, 7))}/${Number(dateStr.slice(8, 10))}`;
      return { dateStr, label, mins, count: daySessions.length, isToday: daysBack === 0 };
    });
  }, [sessionsByDay, dayKey]);

  const maxWeekMin = Math.max(25, ...weekData.map((d) => d.mins));
  const sevenDayTotal = weekData.reduce((acc, d) => acc + d.mins, 0);

  const heatmapCells = useMemo(() => {
    const base = new Date(`${dayKey}T12:00`);
    return Array.from({ length: 28 }, (_, idx) => {
      const daysBack = 27 - idx;
      const dateStr = isoDateOffset(daysBack, base);
      const daySessions = sessionsByDay.get(dateStr) ?? [];
      const mins = daySessions.reduce((acc, s) => acc + s.minutes, 0);
      const level = mins === 0 ? '' : mins < 30 ? 'l1' : mins < 65 ? 'l2' : mins < 100 ? 'l3' : 'l4';
      return { dateStr, mins, level, isToday: daysBack === 0, sessions: daySessions };
    });
  }, [sessionsByDay, dayKey]);

  const filteredAudit = useMemo(
    () => filterAuditEntries(auditLog, auditFilter),
    [auditLog, auditFilter],
  );

  const visibleAudit = useMemo(
    () => filteredAudit.slice(0, auditLimit),
    [filteredAudit, auditLimit],
  );
  const hiddenAuditCount = Math.max(0, filteredAudit.length - visibleAudit.length);

  const groupedAudit = useMemo(() => {
    const groups: Array<{ dayKey: string; label: string; items: AuditEntry[] }> = [];
    for (const entry of visibleAudit) {
      const key = formatAuditDate(entry.timestamp, localDate);
      const last = groups[groups.length - 1];
      if (last && last.dayKey === key) {
        last.items.push(entry);
      } else {
        groups.push({
          dayKey: key,
          label: formatAuditDayHeader(entry.timestamp, key, dayKey, yestKey),
          items: [entry],
        });
      }
    }
    return groups;
  }, [visibleAudit, dayKey, yestKey]);

  const graceLeft = Math.max(0, config.gracePerDay - config.graceUsedToday);
  const selected = heatmapCells.find((c) => c.dateStr === day);
  const selectedEntries = useMemo(
    () => (selected ? buildDayFocusEntries(selected.dateStr, goalsState, selected.sessions) : []),
    [selected, goalsState],
  );
  const goalBreakdown = useMemo(
    () => aggregateGoalFocusBreakdown(goalsState, goalRange, baseNow),
    [goalsState, goalRange, baseNow],
  );
  const visibleGoalBreakdown = goalExpanded ? goalBreakdown.items : goalBreakdown.items.slice(0, 6);
  const rangeStart = heatmapCells[0]?.dateStr ? `${Number(heatmapCells[0].dateStr.slice(5, 7))}/${Number(heatmapCells[0].dateStr.slice(8, 10))}` : '';

  const copySig = async (id: string, sig: string) => {
    try {
      if (window.vigilDesktop?.copyText) await window.vigilDesktop.copyText(sig);
      else await copyBrowserText(sig);
      if (!mountedRef.current) return;
      setSigCopy({ id, ok: true });
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setSigCopy(undefined);
      }, COPY_SUCCESS_MS);
    } catch {
      if (!mountedRef.current) return;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      setSigCopy({ id, ok: false });
    }
  };

  return (
    <div className="ledger-main-grid">
      <div className="pact-col">
        <AppUsage runtime={runtime} config={config} />

        <section className="card" data-tour="review-charts">
          <div className="card-header">
            <h2 className="card-title">
              <BarChart3 size={17} />
              七日专注节律
            </h2>
            <span className="mono" style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
              近 7 天合计 {sevenDayTotal} 分钟
            </span>
          </div>

          <div className="cadence-chart" aria-label="近七日专注柱状图">
            {weekData.map((d) => (
              <button
                key={d.dateStr}
                type="button"
                className={`cadence-col cadence-col-btn${d.isToday ? ' today' : ''}`}
                aria-pressed={d.dateStr === day}
                aria-label={`${d.dateStr} · ${d.mins} 分钟（${d.count} 轮专注）`}
                onClick={() => setDay(d.dateStr === day ? '' : d.dateStr)} data-tool="command"
              >
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                  {d.mins}
                </span>
                <div className="cadence-bar-wrap">
                  <div
                    className={`cadence-bar${d.mins === 0 ? ' is-empty' : ''}`}
                    style={
                      d.mins === 0
                        ? undefined
                        : { height: `${Math.max(8, Math.round((d.mins / maxWeekMin) * 100))}%` }
                    }
                  />
                </div>
                <span
                  style={{
                    fontSize: 11.5,
                    color: d.isToday ? 'var(--ink)' : 'var(--ink-tertiary)',
                    fontWeight: d.isToday ? 700 : 500,
                  }}
                >
                  {d.label}
                </span>
              </button>
            ))}
          </div>

          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
            <div className="heatmap-head-meta">
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>28 天履约热力图</span>
                {rangeStart && <span className="heatmap-range-label mono">{rangeStart} – 今天</span>}
              </div>
              <span role="status" style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
                {selected ? `${selected.dateStr} · ${selected.mins} 分钟` : '点击任意日期查看详情'}
              </span>
            </div>
            <div className="heatmap-grid" aria-label="28天专注热力图" data-tour="review-heatmap">
              {heatmapCells.map((c, i) => (
                <button
                  key={c.dateStr}
                  type="button"
                  className={`heat-cell ${c.level}${c.isToday ? ' is-today' : ''}`}
                  aria-label={`${c.dateStr}${c.isToday ? '（今天）' : ''} · ${c.mins} 分钟`}
                  aria-pressed={c.dateStr === day}
                  tabIndex={day ? (day === c.dateStr ? 0 : -1) : (i === heatmapCells.length - 1 ? 0 : -1)}
                  onKeyDown={(e) => {
                    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -14, ArrowDown: 14 }[e.key];
                    if (!step) return;
                    e.preventDefault();
                    const next = heatmapCells[i + step];
                    if (next) {
                      setDay(next.dateStr);
                      (e.currentTarget.parentElement?.children[i + step] as HTMLElement)?.focus();
                    }
                  }}
                  onClick={() => setDay(c.dateStr === day ? '' : c.dateStr)}
                  title={`${c.dateStr}${c.isToday ? '（今天）' : ''} · ${c.mins} 分钟`} data-tool="command"
                />
              ))}
            </div>
            <div className="heatmap-legend" aria-hidden="true">
              <span>少</span>
              <span className="heatmap-legend-swatch" />
              <span className="heatmap-legend-swatch l1" />
              <span className="heatmap-legend-swatch l2" />
              <span className="heatmap-legend-swatch l3" />
              <span className="heatmap-legend-swatch l4" />
              <span>多</span>
            </div>

            <div className="review-day-detail" role="region" aria-label="选中日期专注详情">
              {selected ? (
                <>
                  <div className="review-day-detail-head">
                    <strong>
                      {selected.dateStr}
                      {selected.isToday ? ' · 今天' : ''}
                    </strong>
                    <button
                      type="button"
                      className="chat-error-close"
                      aria-label="关闭日期详情"
                      onClick={() => setDay('')} data-tool="command"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="review-day-detail-metrics">
                    <span>累计专注 <strong className="mono">{selected.mins}</strong> 分钟</span>
                    <span>完成轮次 <strong className="mono">{selectedEntries.length}</strong> 轮</span>
                  </div>
                  {selectedEntries.length > 0 ? (
                    <div className="review-day-detail-sessions">
                      {selectedEntries.slice(0, expanded ? undefined : SESSION_PREVIEW_LIMIT).map((entry) => (
                        <span
                          key={entry.id}
                          className={`review-day-session-pill${entry.inProgress ? ' is-live' : ''}`}
                          title={entry.goalBreakdown
                            ? entry.goalBreakdown.map((g) => `${g.name} ${formatFocusVerbose(g.seconds)}`).join(' · ')
                            : entry.note}
                        >
                          {entry.label} · {formatFocusVerbose(entry.seconds)}
                          {entry.inProgress ? '（进行中）' : ''}
                        </span>
                      ))}
                      {selectedEntries.length > SESSION_PREVIEW_LIMIT && (
                        <button type="button" className="record-filter-pill" aria-expanded={expanded}
                          onClick={() => setExpanded((open) => !open)} data-tool="command">
                          {expanded ? '收起明细' : `展开其余 ${selectedEntries.length - SESSION_PREVIEW_LIMIT} 轮`}
                        </button>
                      )}
                    </div>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>当天暂无已完成的专注记录</span>
                  )}
                </>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                  点击上方柱状图或热力图任意日期，查看当日专注明细。
                </span>
              )}
            </div>

            {sessions.length === 0 && (
              <p className="review-empty-note">
                完成第一轮专注后，这里会显示每日记录。
              </p>
            )}
          </div>
        </section>

        <section className="card" data-tour="review-goal-breakdown">
          <div className="card-header">
            <h2 className="card-title">
              <Target size={17} />
              目标投入分布
            </h2>
            <div className="audit-filter-bar" role="group" aria-label="切换目标统计范围">
              {([['7d', '近 7 天'], ['28d', '近 28 天'], ['all', '累计']] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="record-filter-pill"
                  aria-pressed={goalRange === key}
                  onClick={() => { setGoalRange(key); setGoalExpanded(false); }} data-tool="command"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {goalBreakdown.items.length > 0 ? (
            <div className="review-goal-list">
              {visibleGoalBreakdown.map((item) => {
                const pct = goalBreakdown.totalSeconds > 0
                  ? Math.max(4, Math.round((item.seconds / goalBreakdown.totalSeconds) * 100))
                  : 0;
                return (
                  <div className="review-goal-row" key={item.key}>
                    <div className="review-goal-head">
                      <span className="review-goal-name" title={item.name}>
                        {item.name}
                        {item.archivedOrDeleted && <small className="review-goal-tag">已归档</small>}
                      </span>
                      <span className="review-goal-meta mono">
                        {formatFocusVerbose(item.seconds)} · {item.rounds} 轮
                      </span>
                    </div>
                    <div className="review-goal-bar-track" aria-hidden="true">
                      <div
                        className={`review-goal-bar-fill${item.isFree ? ' is-free' : ''}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
              {goalBreakdown.items.length > 6 && (
                <button
                  type="button"
                  className="record-filter-pill"
                  aria-expanded={goalExpanded}
                  onClick={() => setGoalExpanded((v) => !v)} data-tool="command"
                >
                  {goalExpanded ? '收起目标' : `展开其余 ${goalBreakdown.items.length - 6} 个目标`}
                </button>
              )}
            </div>
          ) : (
            <p className="review-empty-note">
              开始专注目标后，这里会按目标实时汇总投入时长与轮次分布。
            </p>
          )}
        </section>
      </div>

      <div className="pact-col">
        <section className="card" data-tour="review-summary">
          <div className="card-header">
            <h2 className="card-title">
              <ShieldCheck size={17} />
              今日守护小结
            </h2>
          </div>
          <div className="review-summary-row">
            <div>
              <div className="review-num">{stats.todayFocusMinutes}m</div>
              <div className="review-lbl">今日累计专注</div>
            </div>
            <div>
              <div className="review-num">{stats.blockedAttemptsToday} 次</div>
              <div className="review-lbl">帮你拦下分心</div>
            </div>
            <div>
              <div className="review-num">{graceLeft} / {config.gracePerDay}</div>
              <div className="review-lbl">今日收尾宽限余量</div>
            </div>
          </div>
        </section>

        <section className="card" data-tour="review-audit">
        <div className="card-header">
          <h2 className="card-title">
            <Activity size={17} />
            守护动态
          </h2>
        </div>

        <div className="audit-filter-bar" role="group" aria-label="筛选守护动态">
          {AUDIT_FILTER_OPTIONS.map(({ id: value, label }) => (
            <button
              key={value}
              type="button"
              className="record-filter-pill"
              aria-pressed={auditFilter === value}
              onClick={() => {
                setAuditFilter(value);
                setAuditLimit(AUDIT_PAGE_SIZE);
              }} data-tool="command"
            >
              {label}
            </button>
          ))}
        </div>

        <div className="audit-signature-tools">
          <button
            type="button"
            className="audit-signature-toggle"
            data-tour="review-sig-btn"
            aria-expanded={showSignatures}
            onClick={() => setShowSignatures((v) => !v)} data-tool="command"
          >
            {showSignatures ? '隐藏签名摘要' : '显示签名摘要'}
          </button>
          {showSignatures && !filteredAudit.some((entry) => entry.signaturePreview) && (
            <span role="status">当前列表没有签名摘要</span>
          )}
        </div>

        <div className="audit-list">
          {groupedAudit.length === 0 ? (
            <div className="audit-empty">
              {auditLog.length === 0
                ? '暂无守护动态。完成专注或调整规则后可在这里查看记录。'
                : '当前筛选下暂无对应动态。'}
            </div>
          ) : (
            groupedAudit.map((group) => (
              <div key={group.dayKey}>
                <div className="audit-day-header">{group.label}</div>
                {group.items.map((entry) => (
                  <div key={entry.id} className="audit-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 13 }}>{entry.title}</strong>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-tertiary)' }}>
                        {formatAuditDate(entry.timestamp, auditTime)}
                      </span>
                    </div>
                    {entry.detail && (
                      <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>{entry.detail}</div>
                    )}
                    {showSignatures && entry.signaturePreview && (
                      <div className="audit-sig-row">
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--brass)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          SIG · {entry.signaturePreview}
                        </span>
                        <button
                          type="button"
                          className="audit-sig-copy"
                          aria-label="复制签名摘要"
                          onClick={() => void copySig(entry.id, entry.signaturePreview!)} data-tool="command"
                        >
                          {sigCopy?.id === entry.id && sigCopy.ok ? <CopySuccess /> : (
                            <><Copy size={11} />{sigCopy?.id === entry.id ? '复制失败，重试' : '复制'}</>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
          {hiddenAuditCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginTop: 8, width: '100%' }}
              onClick={() => setAuditLimit((n) => n + AUDIT_PAGE_SIZE)}
              data-tool="command"
            >
              显示更早动态（剩余 {hiddenAuditCount} 条）
            </button>
          )}
        </div>
      </section>
      </div>
    </div>
  );
}
