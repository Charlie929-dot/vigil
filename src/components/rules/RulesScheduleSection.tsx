import { useRef, useState } from 'react';
import { Clock, ExternalLink, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { formatClockMinutes, isCurfewActiveAt, isWindowCovering, parseClockMinutes } from '../../engine/policy';
import {
  clampSimMinuteFromRatio,
  computeSegments,
  computeToggledSimDow,
  getGroupScheduleStatus,
} from './rulesModel';
import type { RulesController } from './useRulesController';

export function RulesScheduleSection({ c }: { c: RulesController }) {
  const { isRemoteManaged, nowDate, panelAnimClass, draft, apps } = c;
  const { config, stage } = draft;
  const { jumpToGroup } = apps;

  const realMinute = nowDate.getHours() * 60 + nowDate.getMinutes();
  const realDow = nowDate.getDay();

  const [showSimulator, setShowSimulator] = useState(false);
  const [simMinute, setSimMinute] = useState(realMinute);
  const [simDow, setSimDow] = useState(realDow);
  const [scrubbing, setScrubbing] = useState(false);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);

  const inspectMinute = showSimulator ? simMinute : realMinute;
  const inspectDow = showSimulator ? simDow : realDow;
  const curfewEndMin = parseClockMinutes(config.curfew.end);
  const curfewEveDow =
    curfewEndMin >= 0 && inspectMinute < curfewEndMin ? (inspectDow + 6) % 7 : inspectDow;
  const isWeekend = curfewEveDow === 5 || curfewEveDow === 6;
  const curfewActive = isCurfewActiveAt(config.curfew, inspectMinute, inspectDow);
  const needlePercent = (inspectMinute / 1440) * 100;
  const curfewStartDisplay = isWeekend ? config.curfew.weekendStart : config.curfew.weekdayStart;
  const curfewSegments = config.curfew.enabled
    ? computeSegments(curfewStartDisplay, config.curfew.end)
    : [];

  const scrubFromClientX = (track: HTMLDivElement, clientX: number) => {
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const nextMin = clampSimMinuteFromRatio((clientX - rect.left) / rect.width);
    if (!showSimulator) {
      setShowSimulator(true);
      setSimDow(realDow);
    }
    setSimMinute(nextMin);
  };

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const track = e.currentTarget;
    scrubTrackRef.current = track;
    setScrubbing(true);
    try {
      track.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events without active pointerId
    }
    scrubFromClientX(track, e.clientX);
  };

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbing || scrubTrackRef.current !== e.currentTarget) return;
    scrubFromClientX(e.currentTarget, e.clientX);
  };

  const handleTrackPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubTrackRef.current !== e.currentTarget) return;
    setScrubbing(false);
    scrubTrackRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };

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
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                    }}
                  >
                    <input
                      type="checkbox"
                      className="switch-input"
                      aria-label="夜间宵禁"
                      checked={config.curfew.enabled}
                      onChange={(e) =>
                        stage({ ...config, curfew: { ...config.curfew, enabled: e.target.checked } })
                      } data-tool="settings"
                    />
                    <span>夜间宵禁</span>
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-expanded={showSimulator}
                  onClick={() => {
                    setShowSimulator((v) => !v);
                    setSimMinute(realMinute);
                    setSimDow(realDow);
                  }} data-tool="command"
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
                        }} data-tool="settings"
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
                        }} data-tool="settings"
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
                        }} data-tool="settings"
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
                  <div
                    className="ribbon-track ribbon-track-interactive"
                    data-scrubbing={scrubbing ? 'true' : undefined}
                    title="点击或拖动时间轴可推演任意时刻状态"
                    onPointerDown={handleTrackPointerDown}
                    onPointerMove={handleTrackPointerMove}
                    onPointerUp={handleTrackPointerEnd}
                    onPointerCancel={handleTrackPointerEnd} data-tool="command"
                  >
                    {curfewSegments.map((seg, i) => (
                      <div
                        key={i}
                        className="ribbon-segment"
                        style={{ left: `${seg.left}%`, width: `${seg.width}%`, background: 'var(--crimson)' }}
                      />
                    ))}
                    <div className="ribbon-needle" style={{ left: `${needlePercent}%` }}>
                      {(showSimulator || scrubbing) && (
                        <span className="ribbon-needle-badge mono" aria-hidden="true">
                          {formatClockMinutes(inspectMinute)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {config.appGroups.map((group) => {
                  const segs = computeSegments(group.start, group.end);
                  const inWindow = isWindowCovering(group.start, group.end, inspectMinute);
                  const { status, label: statusLabel } = getGroupScheduleStatus(inWindow, curfewActive);
                  return (
                    <div key={group.id} className="ribbon-lane">
                      <button
                        type="button"
                        className="ribbon-lane-label ribbon-lane-jump"
                        title={`点击跳转至「应用分组」编辑 ${group.label}`}
                        onClick={() => jumpToGroup(group.id)} data-tool="command"
                      >
                        <span className="ribbon-lane-title-row">
                          <span className="group-swatch" style={{ background: group.color }} />
                          <span className="ribbon-lane-name">{group.label}</span>
                          <ExternalLink size={10} className="ribbon-jump-icon" aria-hidden="true" />
                        </span>
                        <small>
                          {group.start}–{group.end} · {group.minutes}m
                        </small>
                        <span className={`ribbon-status-chip is-${status}`}>{statusLabel}</span>
                      </button>
                      <div
                        className="ribbon-track ribbon-track-interactive"
                        data-scrubbing={scrubbing ? 'true' : undefined}
                        title="点击或拖动时间轴可推演任意时刻状态"
                        onPointerDown={handleTrackPointerDown}
                        onPointerMove={handleTrackPointerMove}
                        onPointerUp={handleTrackPointerEnd}
                        onPointerCancel={handleTrackPointerEnd} data-tool="command"
                      >
                        {segs.map((seg, i) => (
                          <div
                            key={i}
                            className="ribbon-segment"
                            style={{
                              left: `${seg.left}%`,
                              width: `${seg.width}%`,
                              background: group.color,
                              opacity: status === 'allowed' ? 0.92 : 0.42,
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
                      style={{ '--range-fill': `${(simMinute / 1439) * 100}%` } as React.CSSProperties}
                      onChange={(e) => setSimMinute(Number(e.target.value))} data-tool="settings"
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setSimDow(computeToggledSimDow(isWeekend, inspectMinute, config.curfew.end))} data-tool="command"
                    >
                      {isWeekend ? '周末作息' : '工作日作息'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setSimMinute(realMinute);
                        setSimDow(realDow);
                      }} data-tool="command"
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
