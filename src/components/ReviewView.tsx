import { useMemo, useState } from 'react';
import { Activity, BarChart3, ShieldCheck } from 'lucide-react';
import type { AuditEntry, FocusSessionRecord, PolicyConfig, ServerStats } from '../types';

interface ReviewViewProps {
  config: PolicyConfig;
  sessions: FocusSessionRecord[];
  auditLog: AuditEntry[];
  stats: ServerStats;
}

function isoDateOffset(daysBack: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysBack);
  return d.toLocaleDateString('sv-SE');
}

export function ReviewView({ config, sessions, auditLog, stats }: ReviewViewProps) {
  const [showSignatures, setShowSignatures] = useState(false);

  const weekData = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const daysBack = 6 - i;
      const dateStr = isoDateOffset(daysBack);
      const mins = sessions
        .filter((s) => s.date === dateStr)
        .reduce((acc, s) => acc + s.minutes, 0);
      const label =
        daysBack === 0 ? '今天' : `${Number(dateStr.slice(5, 7))}/${Number(dateStr.slice(8, 10))}`;
      return { dateStr, label, mins, isToday: daysBack === 0 };
    });
  }, [sessions]);

  const maxWeekMin = Math.max(25, ...weekData.map((d) => d.mins));
  const sevenDayTotal = weekData.reduce((acc, d) => acc + d.mins, 0);

  const heatmapCells = useMemo(() => {
    return Array.from({ length: 28 }, (_, idx) => {
      const daysBack = 27 - idx;
      const dateStr = isoDateOffset(daysBack);
      const mins = sessions
        .filter((s) => s.date === dateStr)
        .reduce((acc, s) => acc + s.minutes, 0);
      const level = mins === 0 ? '' : mins < 30 ? 'l1' : mins < 65 ? 'l2' : mins < 100 ? 'l3' : 'l4';
      return { dateStr, mins, level };
    });
  }, [sessions]);

  const graceLeft = Math.max(0, config.gracePerDay - config.graceUsedToday);

  return (
    <div className="ledger-main-grid">
      <div className="pact-col">
        <section className="card">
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
              <div key={d.dateStr} className={`cadence-col ${d.isToday ? 'today' : ''}`}>
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                  {d.mins}
                </span>
                <div className="cadence-bar-wrap">
                  <div
                    className="cadence-bar"
                    style={{ height: `${Math.max(4, Math.round((d.mins / maxWeekMin) * 100))}%` }}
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
              </div>
            ))}
          </div>

          <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>28 天履约热力图</span>
              <span style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>浅 → 深（专注时长）</span>
            </div>
            <div className="heatmap-grid" aria-label="28天专注热力图">
              {heatmapCells.map((c) => (
                <div
                  key={c.dateStr}
                  className={`heat-cell ${c.level}`}
                  title={`${c.dateStr} · ${c.mins} 分钟`}
                />
              ))}
            </div>
            {sessions.length === 0 && (
              <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--ink-tertiary)' }}>
                完成第一轮专注后，这里会温柔地记录下每一天的推进。
              </p>
            )}
          </div>
        </section>

        <section className="card">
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
      </div>

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">
            <Activity size={17} />
            守护动态
          </h2>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setShowSignatures((v) => !v)}
          >
            {showSignatures ? '隐藏签名指纹' : '显示签名凭证'}
          </button>
        </div>

        <div className="audit-list">
          {auditLog.map((entry) => (
            <div key={entry.id} className="audit-item">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{entry.title}</strong>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-tertiary)' }}>
                  {new Date(entry.timestamp).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
              {entry.detail && (
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>{entry.detail}</div>
              )}
              {showSignatures && entry.signaturePreview && (
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--brass)' }}>
                  SIG · {entry.signaturePreview}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
