import { Clock, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { formatClockMinutes, isWindowCovering, parseClockMinutes } from '../../engine/policy';
import { computeSegments } from './rulesModel';
import type { RulesController } from './useRulesController';

export function RulesScheduleSection({ c }: { c: RulesController }) {
  const {
    config,
    curfewActive,
    curfewSegments,
    curfewStartDisplay,
    inspectMinute,
    isRemoteManaged,
    isWeekend,
    needlePercent,
    panelAnimClass,
    realDow,
    realMinute,
    setShowSimulator,
    setSimDow,
    setSimMinute,
    showSimulator,
    simMinute,
    stage,
  } = c;
  return (
<>
          <section className={`card ${panelAnimClass}`} key="cat-schedule" data-tour="rules-curfew">
            <div className="card-header">
              <h2 className="card-title">
                <Clock size={17} />
                夜间休息
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span
                  className={`chip ${curfewActive ? 'chip-crimson' : config.curfew.enabled ? 'chip-emerald' : ''}`}
                >
                  {curfewActive
                    ? '夜间休息时段'
                    : config.curfew.enabled
                      ? '日间守护运行'
                      : '夜间宵禁未开启'}{' '}
                  · {formatClockMinutes(inspectMinute)}
                </span>
                {!isRemoteManaged && (
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      className="switch-input"
                      checked={config.curfew.enabled}
                      onChange={(e) =>
                        stage({ ...config, curfew: { ...config.curfew, enabled: e.target.checked } })
                      }
                    />
                    <span>夜间宵禁</span>
                  </label>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-expanded={showSimulator}
                  onClick={() => {
                    setShowSimulator((v) => !v);
                    setSimMinute(realMinute);
                    setSimDow(realDow);
                  }}
                >
                  <SlidersHorizontal size={13} />
                  {showSimulator ? '收起推演' : '推演其他时段'}
                </button>
              </div>
            </div>

            {!isRemoteManaged && (
              <div className="rule-fold" data-open={config.curfew.enabled} inert={!config.curfew.enabled}>
                <div className="rule-fold-inner">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '4px 4px 10px',
                      flexWrap: 'wrap',
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                    }}
                  >
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>工作日每晚</span>
                      <input
                        type="time"
                        aria-label="工作日宵禁开始时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.weekdayStart}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, weekdayStart: e.target.value } });
                        }}
                      />
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>周末每晚</span>
                      <input
                        type="time"
                        aria-label="周末宵禁开始时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.weekendStart}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, weekendStart: e.target.value } });
                        }}
                      />
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>至次日</span>
                      <input
                        type="time"
                        aria-label="夜间宵禁结束时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.end}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, end: e.target.value } });
                        }}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}

            <div className="ribbon-wrapper">
              <div className="ribbon-ticks" style={{ paddingLeft: 108 }}>
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>24:00</span>
              </div>

              <div className="ribbon-lanes">
                <div className="ribbon-lane">
                  <div className="ribbon-lane-label" style={{ color: 'var(--crimson)' }}>
                    夜间休息
                    <small>{config.curfew.enabled ? `${curfewStartDisplay}–${config.curfew.end}` : '未开启'}</small>
                  </div>
                  <div className="ribbon-track">
                    {curfewSegments.map((seg, i) => (
                      <div
                        key={i}
                        className="ribbon-segment"
                        style={{ left: `${seg.left}%`, width: `${seg.width}%`, background: 'var(--crimson)' }}
                      />
                    ))}
                    <div className="ribbon-needle" style={{ left: `${needlePercent}%` }} />
                  </div>
                </div>

                {config.appGroups.map((group) => {
                  const segs = computeSegments(group.start, group.end);
                  const inWin = isWindowCovering(group.start, group.end, inspectMinute) && !curfewActive;
                  return (
                    <div key={group.id} className="ribbon-lane">
                      <div className="ribbon-lane-label" title={group.label}>
                        {group.label}
                        <small>
                          {group.start}–{group.end}
                        </small>
                        <small>每日 {group.minutes} 分钟</small>
                      </div>
                      <div className="ribbon-track">
                        {segs.map((seg, i) => (
                          <div
                            key={i}
                            className="ribbon-segment"
                            style={{
                              left: `${seg.left}%`,
                              width: `${seg.width}%`,
                              background: group.color,
                              opacity: inWin ? 0.92 : 0.42,
                            }}
                          />
                        ))}
                        <div className="ribbon-needle" style={{ left: `${needlePercent}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="rule-fold" data-open={showSimulator} inert={!showSimulator}>
                <div className="rule-fold-inner">
                  <div className="scrubber-controls">
                    <input
                      type="range"
                      min={0}
                      max={1439}
                      step={5}
                      value={simMinute}
                      aria-label="模拟时间推演滑块"
                      className="range-slider"
                      onChange={(e) => setSimMinute(Number(e.target.value))}
                    />
                    <button type="button" className="btn btn-sm" onClick={() => setSimDow(isWeekend ? 3 : 5)}>
                      {isWeekend ? '周末作息' : '工作日作息'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setSimMinute(realMinute);
                        setSimDow(realDow);
                      }}
                    >
                      <RotateCcw size={13} />
                      回到此刻
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </section>
</>
  );
}
