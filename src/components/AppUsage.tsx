import { createContext, useContext, useState } from 'react';
import { Monitor } from 'lucide-react';
import type { DesktopRuntimeStatus, PolicyConfig } from '../types';
import { formatAppLabel, normalizeProcessName } from '../engine/policy';
import './AppUsage.css';

export const UsageDemo = createContext<string | null>(null);

function duration(seconds: number) {
  const n = Math.round(seconds);
  if (n < 60) return n + ' 秒';
  return (n >= 3600 ? Math.floor(n / 3600) + ' 小时 ' : '') + (Math.floor(n / 60) % 60) + ' 分钟';
}

function deriveRuleBadge(
  processName: string,
  config?: PolicyConfig,
): { label: string; tone: 'group' | 'blocked' | 'allowed' } | null {
  if (!config) return null;
  const norm = normalizeProcessName(processName);
  if (!norm) return null;
  const group = config.appGroups?.find((g) => g.apps.some((a) => normalizeProcessName(a) === norm));
  if (group) return { label: group.label, tone: 'group' };
  const inBlocked =
    (config.blockedApps ?? []).some((a) => normalizeProcessName(a) === norm) ||
    (config.mode === 'blacklist' && (config.patterns ?? []).some((a) => normalizeProcessName(a) === norm));
  if (inBlocked) return { label: '已限制', tone: 'blocked' };
  const inAllowed = (config.allowed ?? []).some((a) => normalizeProcessName(a) === norm);
  if (inAllowed) return { label: '已放行', tone: 'allowed' };
  if (config.mode === 'whitelist') return { label: '默认限制', tone: 'blocked' };
  return null;
}

export function AppUsage({ runtime, config }: { runtime: DesktopRuntimeStatus; config?: PolicyConfig }) {
  const demo = useContext(UsageDemo);
  const [week, setWeek] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const totals = new Map<string, number>();
  for (let i = 0; i < (week ? 7 : 1); i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const rows = demo
      ? demo === 'clean'
        ? {}
        : { Code: 4520 + i * 80, Chrome: 2180, WeChat: 780, Bilibili: demo === 'bilibili' ? 6120 : 360 }
      : runtime.usageDays?.[d.toLocaleDateString('sv-SE')];
    for (const [name, n] of Object.entries(rows ?? {})) {
      totals.set(name, (totals.get(name) ?? 0) + n);
    }
  }
  const apps = [...totals].sort((a, b) => b[1] - a[1]);
  const total = apps.reduce((sum, [, n]) => sum + n, 0);

  return (
    <section className="card app-usage">
      <div className="card-header">
        <h2 className="card-title">
          <Monitor size={17} />
          用量统计
        </h2>
        <div className="app-usage-seg" role="group" aria-label="统计周期">
          {['今天', '近 7 天'].map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={week === !!i}
              onClick={() => {
                setWeek(!!i);
                setExpanded(false);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {demo && <p className="review-lbl">模拟数据 · 切换任务栏应用查看示例，选择「纯净桌面」清空示例</p>}
      {!demo && !runtime.isDesktop ? (
        <p>请在桌面端查看各应用前台使用时间。</p>
      ) : runtime.privacyMode && !demo ? (
        <p>隐私模式下已暂停统计并隐藏记录。</p>
      ) : (
        <>
          <div className="review-num">{duration(total)}</div>
          <div className="review-lbl">前台使用时间 · {apps.length} 个应用</div>
          <div className="app-usage-list">
            {!apps.length && <p>暂无记录，使用应用后会在这里显示。</p>}
            {apps.slice(0, expanded ? apps.length : 5).map(([name, seconds]) => {
              const pct = total > 0 ? Math.round((seconds / total) * 100) : 0;
              const widthPct = total > 0 ? (seconds / total) * 100 : 0;
              const label = formatAppLabel(name);
              const badge = deriveRuleBadge(name, config);
              return (
                <div className="app-time" key={name}>
                  <div className="app-time-name">
                    <strong title={name}>{label}</strong>
                    {badge && <span className={`app-time-badge is-${badge.tone}`}>{badge.label}</span>}
                  </div>
                  <span>
                    {duration(seconds)} · {pct}%
                  </span>
                  <div className="app-time-bar">
                    <i style={{ width: `${widthPct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
          {apps.length > 5 && (
            <button type="button" className="app-usage-expand-btn" onClick={() => setExpanded(!expanded)}>
              {expanded ? '收起' : `查看全部应用（${apps.length}）`}
            </button>
          )}
          {!demo && (
            <p className="review-lbl">
              {!runtime.watcherReady && '前台检测未就绪，统计暂停。'}
              按进程名合并，锁屏或空闲满一分钟暂停。仅保存在本机，保留近 7 天。
            </p>
          )}
        </>
      )}
    </section>
  );
}
