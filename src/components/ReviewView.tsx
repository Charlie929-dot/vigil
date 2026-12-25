import { useMemo, useState } from 'react';
import { Activity, BarChart3, Clock, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import type { AuditEntry, FocusSessionRecord, PolicyConfig, ServerStats } from '../types';
import {
  AUDIT_CATEGORY_LABEL,
  AUDIT_FILTER_OPTIONS,
  classifyAuditEntry,
  filterAuditEntries,
  type AuditFilter,
} from '../engine/reviewFilter';
import { AppUsage } from './AppUsage';

interface ReviewViewProps {
  runtime: import('../types').DesktopRuntimeStatus;
  config: PolicyConfig;
  sessions: FocusSessionRecord[];
  auditLog: AuditEntry[];
  stats: ServerStats;
  nowMs?: number;
}

function isoDateOffset(daysBack: number, base: Date = new Date()): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  d.setDate(d.getDate() - daysBack);
  return d.toLocaleDateString('sv-SE');
}

export function ReviewView({ config, sessions, auditLog, stats, runtime, nowMs }: ReviewViewProps) {
  const [showSignatures, setShowSignatures] = useState(false);
  const [day, setDay] = useState('');
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const dayKey = isoDateOffset(0, new Date(nowMs ?? Date.now()));
  const weekData = useMemo(() => {
    const base = new Date(`${dayKey}T12:00`);
    return Array.from({ length: 7 }, (_, i) => {
      const daysBack = 6 - i;
      const dateStr = isoDateOffset(daysBack, base);
      const mins = sessions
        .filter((s) => s.date === dateStr)
        .reduce((acc, s) => acc + s.minutes, 0);
      const label =
        daysBack === 0 ? '今天' : `${Number(dateStr.slice(5, 7))}/${Number(dateStr.slice(8, 10))}`;
      return { dateStr, label, mins, isToday: daysBack === 0 };
    });
  }, [sessions, dayKey]);

  const maxWeekMin = Math.max(25, ...weekData.map((d) => d.mins));
  const sevenDayTotal = weekData.reduce((acc, d) => acc + d.mins, 0);

  const heatmapCells = useMemo(() => {
    const base = new Date(`${dayKey}T12:00`);
    return Array.from({ length: 28 }, (_, idx) => {
      const daysBack = 27 - idx;
      const dateStr = isoDateOffset(daysBack, base);
      const mins = sessions
        .filter((s) => s.date === dateStr)
        .reduce((acc, s) => acc + s.minutes, 0);
      const level = mins === 0 ? '' : mins < 30 ? 'l1' : mins < 65 ? 'l2' : mins < 100 ? 'l3' : 'l4';
      return { dateStr, mins, level };
    });
  }, [sessions, dayKey]);

  const graceLeft = Math.max(0, config.gracePerDay - config.graceUsedToday);
  const selected = heatmapCells.find((c) => c.dateStr === day);
  const filteredAudit = useMemo(
    () => filterAuditEntries(auditLog, auditFilter),
    [auditLog, auditFilter],
  );

  return (
    <div className="ledger-main-grid">
      <div className="pact-col">
        <AppUsage runtime={runtime} />
        <section className="card" data-tour="review-summary">
          <div className="card-header">
            <h2 className="card-title">
              <ShieldCheck size={17} />
              今日守护小结
            </h2>
            {stats.streakDays > 0 && (
              <span className="chip chip-emerald">连续专注 {stats.streakDays} 天</span>
            )}
          </div>
          <div className="review-summary-row">
            <div className="review-metric">
              <span className="review-metric-icon" aria-hidden="true"><Clock size={14} /></span>
              <div className="review-num">{stats.todayFocusMinutes}m</div>
              <div className="review-lbl">今日累计专注</div>
            </div>
            <div className="review-metric">
              <span className="review-metric-icon is-warm" aria-hidden="true"><ShieldAlert size={14} /></span>
              <div className="review-num">{stats.blockedAttemptsToday} 次</div>
              <div className="review-lbl">帮你拦下分心</div>
            </div>
            <div className="review-metric">
              <span className="review-metric-icon is-brass" aria-hidden="true"><Sparkles size={14} /></span>
              <div className="review-num">{graceLeft} / {config.gracePerDay}</div>
              <div className="review-lbl">今日收尾宽限余量</div>
            </div>
          </div>
        </section>

        <section className="card" data-tour="review-charts">
          <div className="card-header">
            <h2 className="card-title">
              <BarChart3 size={17} />
              七日专注节律
            </h2>
            <span className="chip mono">
              近 7 天合计 {sevenDayTotal} 分钟
            </span>
          </div>

          <div className="cadence-chart" aria-label="近七日专注柱状图">
            {weekData.map((d) => (
              <div
                key={d.dateStr}
                className={`cadence-col ${d.isToday ? 'today' : ''}`}
                title={`${d.dateStr} · ${d.mins} 分钟`}
              >
                <span className="cadence-val mono">{d.mins}</span>
                <div className="cadence-bar-wrap">
                  <div
                    className="cadence-bar"
                    style={{ height: `${Math.max(4, Math.round((d.mins / maxWeekMin) * 100))}%` }}
                  />
                </div>
                <span className={`cadence-day ${d.isToday ? 'is-today' : ''}`}>{d.label}</span>
              </div>
            ))}
          </div>

          <div className="review-heatmap-section">
            <div className="review-heatmap-head">
              <span className="review-heatmap-title">28 天履约热力图</span>
              <span role="status" className="review-heatmap-status">
                {selected ? `${selected.dateStr} · ${selected.mins} 分钟` : '点击或用方向键查看每日时长'}
              </span>
            </div>
            <div className="heatmap-grid" aria-label="28天专注热力图" data-tour="review-heatmap">
              {heatmapCells.map((c, i) => (
                <button
                  key={c.dateStr}
                  className={`heat-cell ${c.level}`}
                  aria-label={`${c.dateStr} · ${c.mins} 分钟`}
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
                  title={`${c.dateStr} · ${c.mins} 分钟`}
                />
              ))}
            </div>
            <div className="heatmap-legend" aria-hidden="true">
              <span>少</span>
              <i className="heat-swatch" />
              <i className="heat-swatch l1" />
              <i className="heat-swatch l2" />
              <i className="heat-swatch l3" />
              <i className="heat-swatch l4" />
              <span>多</span>
            </div>
            {sessions.length === 0 && (
              <p className="review-empty-note">
                完成第一轮专注后，这里会温柔地记录下每一天的推进。
              </p>
            )}
          </div>
        </section>
      </div>

      <section className="card review-audit-card" data-tour="review-audit">
        <div className="card-header">
          <h2 className="card-title">
            <Activity size={17} />
            守护动态
          </h2>
          <button
            className="btn btn-ghost btn-sm"
            data-tour="review-sig-btn"
            aria-expanded={showSignatures}
            onClick={() => setShowSignatures((v) => !v)}
          >
            {showSignatures ? '隐藏签名指纹' : '显示签名凭证'}
          </button>
        </div>

        <div className="audit-filter-bar" role="group" aria-label="按事件类型筛选守护动态">
          {AUDIT_FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={auditFilter === opt.id}
              className={`audit-filter-pill ${auditFilter === opt.id ? 'is-active' : ''}`}
              onClick={() => setAuditFilter(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="audit-list">
          {filteredAudit.length === 0 ? (
            <div className="audit-empty">
              <p>{auditLog.length === 0 ? '暂无守护动态记录' : '当前分类暂无记录'}</p>
              {auditFilter !== 'all' && (
                <button type="button" className="btn btn-sm" onClick={() => setAuditFilter('all')}>
                  查看全部动态
                </button>
              )}
            </div>
          ) : (
            filteredAudit.map((entry) => {
              const cat = classifyAuditEntry(entry);
              return (
                <div key={entry.id} className="audit-item" data-category={cat}>
                  <div className="audit-item-head">
                    <span className="audit-cat-dot" aria-hidden="true" />
                    <strong>{entry.title}</strong>
                    <span className="audit-cat-tag">{AUDIT_CATEGORY_LABEL[cat]}</span>
                    <span className="audit-time mono">
                      {new Date(entry.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  {entry.detail && <div className="audit-detail">{entry.detail}</div>}
                  {showSignatures && entry.signaturePreview && (
                    <div className="audit-sig mono">SIG · {entry.signaturePreview}</div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
