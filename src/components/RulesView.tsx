import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Clock,
  Globe,
  Layers,
  Lock,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppGroup,
  DesktopRuntimeStatus,
  GroupGrant,
  PolicyConfig,
  VisibleWindowInfo,
} from '../types';
import {
  groupBudget,
  formatAppLabel,
  formatClockMinutes,
  isCurfewActiveAt,
  isValidDomainHost,
  isWindowCovering,
  normalizeProcessName,
  parseClockMinutes,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from '../engine/policy';
import { normalizeDomainInput } from '../engine/setupGuides';

interface RulesViewProps {
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  nowMs?: number;
  onListWindows?: () => Promise<VisibleWindowInfo[]>;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onAskGuardian: (prefill: string) => void;
}

const QUICK_PICK_EXCLUDED_PROCS = new Set(['vigil', 'electron']);

function computeSegments(startStr: string, endStr: string): { left: number; width: number }[] {
  const s = parseClockMinutes(startStr);
  const e = parseClockMinutes(endStr);
  if (s < 0 || e < 0) return [];
  if (s === e) return [{ left: 0, width: 100 }];
  if (s < e) {
    return [{ left: (s / 1440) * 100, width: ((e - s) / 1440) * 100 }];
  }
  return [
    { left: (s / 1440) * 100, width: ((1440 - s) / 1440) * 100 },
    { left: 0, width: (e / 1440) * 100 },
  ];
}

export function RulesView({
  config,
  runtime,
  activeGrant,
  policyDigest,
  nowMs,
  onListWindows,
  onUpdateConfig,
  onAskGuardian,
}: RulesViewProps) {
  const nowDate = new Date(nowMs ?? Date.now());
  const realMinute = nowDate.getHours() * 60 + nowDate.getMinutes();
  const realDow = nowDate.getDay();

  const [showSimulator, setShowSimulator] = useState(false);
  const [simMinute, setSimMinute] = useState(realMinute);
  const [simDow, setSimDow] = useState(realDow);
  const [showAdvancedDomains, setShowAdvancedDomains] = useState(false);
  const [newAllowDomain, setNewAllowDomain] = useState('');
  const [newAssistantDomain, setNewAssistantDomain] = useState('');
  const [newBlockDomain, setNewBlockDomain] = useState('');

  // Editable app lists (local mode)
  const [newAllowedApp, setNewAllowedApp] = useState('');
  const [newPatternApp, setNewPatternApp] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [newGroupMemberApp, setNewGroupMemberApp] = useState('');
  const [windowPickerScope, setWindowPickerScope] = useState<string | null>(null);
  const [visibleWindowProcs, setVisibleWindowProcs] = useState<string[]>([]);

  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newGroupLabel, setNewGroupLabel] = useState('');
  const [newGroupApps, setNewGroupApps] = useState('');
  const [newGroupStart, setNewGroupStart] = useState('19:00');
  const [newGroupEnd, setNewGroupEnd] = useState('22:00');
  const [newGroupMinutes, setNewGroupMinutes] = useState(30);

  const isRemoteManaged = runtime.connectionMode === 'remote';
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

  const handleGroupMinutesChange = (group: AppGroup, delta: number) => {
    const nextMins = Math.max(0, Math.min(1440, group.minutes + delta));
    const nextConfig: PolicyConfig = {
      ...config,
      appGroups: config.appGroups.map((g) => (g.id === group.id ? { ...g, minutes: nextMins } : g)),
    };
    void onUpdateConfig(nextConfig, `调整分组额度 · ${group.label}`, `每日上限改为 ${nextMins} 分钟`).catch(() => {});
  };

  const assistantDomains = config.assistantDomains ?? [];

  const handleAddDomain = async (target: 'allowed' | 'assistant' | 'blocked', raw: string) => {
    const clean = normalizeDomainInput(raw);
    if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) return;
    try {
      if (target === 'allowed') {
        if (config.allowedDomains.includes(clean)) return;
        await onUpdateConfig(
          {
            ...config,
            blockedDomains: config.blockedDomains.filter((d) => d !== clean),
            allowedDomains: [...config.allowedDomains, clean],
          },
          `添加允许站点 · ${clean}`,
          '加入学习与工作允许清单',
        );
        setNewAllowDomain('');
      } else if (target === 'assistant') {
        if (assistantDomains.includes(clean)) return;
        await onUpdateConfig(
          {
            ...config,
            blockedDomains: config.blockedDomains.filter((d) => d !== clean),
            assistantDomains: [...assistantDomains, clean],
          },
          `添加助手免锁域名 · ${clean}`,
          '宵禁期间仍可访问',
        );
        setNewAssistantDomain('');
      } else {
        if (config.blockedDomains.includes(clean)) return;
        await onUpdateConfig(
          {
            ...config,
            allowedDomains: config.allowedDomains.filter((d) => d !== clean),
            assistantDomains: assistantDomains.filter((d) => d !== clean),
            blockedDomains: [...config.blockedDomains, clean],
          },
          `添加暂缓站点 · ${clean}`,
          '加入专注期拦截清单',
        );
        setNewBlockDomain('');
      }
    } catch {
      // error toast handled by parent
    }
  };

  const handleRemoveDomain = (target: 'allowed' | 'assistant' | 'blocked', domain: string) => {
    if (target === 'allowed') {
      void onUpdateConfig(
        { ...config, allowedDomains: config.allowedDomains.filter((d) => d !== domain) },
        `移除允许站点 · ${domain}`,
        '',
      ).catch(() => {});
    } else if (target === 'assistant') {
      void onUpdateConfig(
        { ...config, assistantDomains: assistantDomains.filter((d) => d !== domain) },
        `移除助手免锁域名 · ${domain}`,
        '',
      ).catch(() => {});
    } else {
      void onUpdateConfig(
        { ...config, blockedDomains: config.blockedDomains.filter((d) => d !== domain) },
        `解除网站限制 · ${domain}`,
        '',
      ).catch(() => {});
    }
  };

  const handleCreateGroup = async () => {
    const label = newGroupLabel.trim();
    const apps = Array.from(
      new Set(
        newGroupApps
          .split(/[,，\s]+/)
          .map((s) => normalizeProcessName(s))
          .filter((p) => Boolean(p) && !RECOGNIZED_BROWSERS.has(p) && !PROTECTED_SYSTEM_PROCS.has(p)),
      ),
    );
    if (!label || apps.length === 0) return;
    const appSet = new Set(apps);
    const palette = ['#C85A32', '#2B6E5C', '#4E6B8A', '#7D5A8B', '#8E7340'];
    const id = `grp-${Date.now().toString(36)}`;
    const parsedMinutes = Number(newGroupMinutes);
    const nextGroup: AppGroup = {
      id,
      label,
      apps,
      start: newGroupStart,
      end: newGroupEnd,
      minutes: Math.max(0, Math.min(1440, Number.isFinite(parsedMinutes) ? Math.round(parsedMinutes) : 30)),
      usedMinutes: 0,
      color: palette[config.appGroups.length % palette.length],
    };
    const nextConfig: PolicyConfig = {
      ...config,
      allowed: config.allowed.filter((a) => !appSet.has(normalizeProcessName(a))),
      appGroups: [...config.appGroups, nextGroup],
    };
    try {
      await onUpdateConfig(nextConfig, `新建应用组 · ${label}`, `包含 ${apps.join(', ')}`);
      setNewGroupLabel('');
      setNewGroupApps('');
      setShowNewGroupForm(false);
    } catch {
      // error toast handled by parent
    }
  };

  const handleDeleteGroup = (group: AppGroup) => {
    const remainingGroups = config.appGroups.filter((g) => g.id !== group.id);
    const stillInOtherGroup = new Set(
      remainingGroups.flatMap((g) => g.apps.map((a) => normalizeProcessName(a))),
    );
    const removedApps = new Set(group.apps.map((a) => normalizeProcessName(a)));
    const nextConfig: PolicyConfig = {
      ...config,
      patterns: config.patterns.filter((p) => {
        const clean = normalizeProcessName(p);
        return !removedApps.has(clean) || stillInOtherGroup.has(clean);
      }),
      appGroups: remainingGroups,
    };
    if (editingGroupId === group.id) setEditingGroupId(null);
    if (windowPickerScope === `group:${group.id}`) setWindowPickerScope(null);
    void onUpdateConfig(nextConfig, `删除应用组 · ${group.label}`, '').catch(() => {});
  };

  const toggleWindowPicker = async (scope: string) => {
    if (windowPickerScope === scope) {
      setWindowPickerScope(null);
      return;
    }
    setWindowPickerScope(scope);
    if (!onListWindows) return;
    try {
      const list = await onListWindows();
      const procs = Array.from(
        new Set(
          list
            .map((w) => normalizeProcessName(w.process))
            .filter((p) => Boolean(p) && !QUICK_PICK_EXCLUDED_PROCS.has(p)),
        ),
      );
      setVisibleWindowProcs(procs);
    } catch {
      setVisibleWindowProcs([]);
    }
  };

  const handleAddAllowedApp = async (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return;
    const alreadyAllowed = config.allowed.some((a) => normalizeProcessName(a) === clean);
    const inAnyGroup = config.appGroups.some((g) => g.apps.some((a) => normalizeProcessName(a) === clean));
    const inPatterns = config.patterns.some((p) => normalizeProcessName(p) === clean);
    if (alreadyAllowed && !inAnyGroup && !inPatterns) return;
    try {
      await onUpdateConfig(
        {
          ...config,
          allowed: alreadyAllowed ? config.allowed : [...config.allowed, clean],
          patterns: config.patterns.filter((p) => normalizeProcessName(p) !== clean),
          appGroups: config.appGroups.map((g) => ({
            ...g,
            apps: g.apps.filter((a) => normalizeProcessName(a) !== clean),
          })),
        },
        `添加不限时应用 · ${formatAppLabel(clean)}`,
        inAnyGroup ? `${clean}（已同时移出受控应用组）` : clean,
      );
      setNewAllowedApp('');
    } catch {
      // error toast handled by parent
    }
  };

  const handleRemoveAllowedApp = (app: string) => {
    void onUpdateConfig(
      { ...config, allowed: config.allowed.filter((a) => a !== app) },
      `移除不限时应用 · ${formatAppLabel(app)}`,
      app,
    ).catch(() => {});
  };

  const handleAddPatternApp = async (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (
      !clean ||
      RECOGNIZED_BROWSERS.has(clean) ||
      PROTECTED_SYSTEM_PROCS.has(clean) ||
      config.patterns.some((p) => normalizeProcessName(p) === clean)
    ) {
      return;
    }
    try {
      await onUpdateConfig(
        {
          ...config,
          allowed: config.allowed.filter((a) => normalizeProcessName(a) !== clean),
          patterns: [...config.patterns, clean],
        },
        `添加受限应用 · ${formatAppLabel(clean)}`,
        clean,
      );
      setNewPatternApp('');
    } catch {
      // error toast handled by parent
    }
  };

  const handleRemovePatternApp = (app: string) => {
    void onUpdateConfig(
      { ...config, patterns: config.patterns.filter((p) => p !== app) },
      `解除受限应用 · ${formatAppLabel(app)}`,
      app,
    ).catch(() => {});
  };

  const handleAddGroupApp = async (group: AppGroup, raw: string) => {
    const clean = normalizeProcessName(raw);
    if (
      !clean ||
      RECOGNIZED_BROWSERS.has(clean) ||
      PROTECTED_SYSTEM_PROCS.has(clean) ||
      group.apps.some((a) => normalizeProcessName(a) === clean)
    ) {
      return;
    }
    const nextConfig: PolicyConfig = {
      ...config,
      allowed: config.allowed.filter((a) => normalizeProcessName(a) !== clean),
      appGroups: config.appGroups.map((g) =>
        g.id === group.id
          ? { ...g, apps: [...g.apps, clean] }
          : { ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== clean) },
      ),
    };
    try {
      await onUpdateConfig(nextConfig, `分组添加应用 · ${group.label}`, formatAppLabel(clean));
      setNewGroupMemberApp('');
    } catch {
      // error toast handled by parent
    }
  };

  const handleRemoveGroupApp = (group: AppGroup, app: string) => {
    const cleanRemoved = normalizeProcessName(app);
    const nextGroups = config.appGroups.map((g) =>
      g.id === group.id ? { ...g, apps: g.apps.filter((a) => a !== app) } : g,
    );
    const stillInAnyGroup = nextGroups.some((g) =>
      g.apps.some((a) => normalizeProcessName(a) === cleanRemoved),
    );
    const nextConfig: PolicyConfig = {
      ...config,
      patterns: stillInAnyGroup
        ? config.patterns
        : config.patterns.filter((p) => normalizeProcessName(p) !== cleanRemoved),
      appGroups: nextGroups,
    };
    void onUpdateConfig(nextConfig, `分组移除应用 · ${group.label}`, formatAppLabel(app)).catch(() => {});
  };

  const handleGroupWindowChange = (group: AppGroup, field: 'start' | 'end', value: string) => {
    if (parseClockMinutes(value) < 0) return;
    const nextStart = field === 'start' ? value : group.start;
    const nextEnd = field === 'end' ? value : group.end;
    const nextConfig: PolicyConfig = {
      ...config,
      appGroups: config.appGroups.map((g) =>
        g.id === group.id ? { ...g, start: nextStart, end: nextEnd } : g,
      ),
    };
    void onUpdateConfig(nextConfig, `调整分组时段 · ${group.label}`, `${nextStart}–${nextEnd}`).catch(() => {});
  };

  const [category, setCategory] = useState(0);
  const categories = [['时间安排', Clock], ['应用分组', Layers], ['网站访问', Globe]] as const;
  return (
    <div className="rule-pages">
      {/* Top Authority Bar */}
      <div className="rules-top-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className={`chip ${isRemoteManaged ? 'chip-emerald' : 'chip-brass'}`}>
            {isRemoteManaged ? (
              <>
                <Lock size={12} />
                由 {config.agentName} 远程托管
              </>
            ) : (
              <>本机规则管理</>
            )}
          </span>
          <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
            {isRemoteManaged
              ? '远程守护模式下，本地无法直接改写规则，如需调整可向 Personal Agent 申请。'
              : '规则修改后会自动重新签名并立即生效。'}
          </span>
        </div>

        {isRemoteManaged && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onAskGuardian('我想调整一下应用组或休息时段，可以帮我看下吗？')}
          >
            <MessageSquare size={14} />
            向 {config.agentName} 申请调整
          </button>
        )}
      </div>

      <nav className="rule-selector" aria-label="规则类别">
        {categories.map(([label, Icon], i) => (
          <button key={label} aria-pressed={category === i} onClick={() => setCategory(i)}>
            <Icon size={17}/>{label}
          </button>
        ))}
      </nav>
      <section className="card" hidden={category !== 0}>
        <div className="card-header">
          <h2 className="card-title">
            <Clock size={17} />
            昼夜时间律
          </h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={`chip ${curfewActive ? 'chip-crimson' : config.curfew.enabled ? 'chip-emerald' : ''}`}>
              {curfewActive
                ? '夜间休息时段'
                : config.curfew.enabled
                  ? '日间守护运行'
                  : '夜间宵禁未开启'} · {formatClockMinutes(inspectMinute)}
            </span>
            {!isRemoteManaged && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ink-secondary)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  className="switch-input"
                  checked={config.curfew.enabled}
                  onChange={(e) =>
                    void onUpdateConfig(
                      { ...config, curfew: { ...config.curfew, enabled: e.target.checked } },
                      e.target.checked ? '开启夜间宵禁' : '关闭夜间宵禁',
                      e.target.checked
                        ? config.curfew.weekdayStart === config.curfew.weekendStart
                          ? `${config.curfew.weekdayStart}–${config.curfew.end}`
                          : `工作日 ${config.curfew.weekdayStart} / 周末 ${config.curfew.weekendStart}–${config.curfew.end}`
                        : '',
                    ).catch(() => {})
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

        {!isRemoteManaged && config.curfew.enabled && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--ink-secondary)' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span>工作日每晚</span>
              <input
                type="time"
                aria-label="工作日宵禁开始时间"
                className="text-input mono"
                style={{ width: 112, height: 30, fontSize: 12 }}
                value={config.curfew.weekdayStart}
                onChange={(e) => {
                  if (parseClockMinutes(e.target.value) < 0) return;
                  void onUpdateConfig(
                    { ...config, curfew: { ...config.curfew, weekdayStart: e.target.value } },
                    '调整工作日宵禁开始时间',
                    `工作日 ${e.target.value}–${config.curfew.end}`,
                  ).catch(() => {});
                }}
              />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span>周末每晚</span>
              <input
                type="time"
                aria-label="周末宵禁开始时间"
                className="text-input mono"
                style={{ width: 112, height: 30, fontSize: 12 }}
                value={config.curfew.weekendStart}
                onChange={(e) => {
                  if (parseClockMinutes(e.target.value) < 0) return;
                  void onUpdateConfig(
                    { ...config, curfew: { ...config.curfew, weekendStart: e.target.value } },
                    '调整周末宵禁开始时间',
                    `周末 ${e.target.value}–${config.curfew.end}`,
                  ).catch(() => {});
                }}
              />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span>至次日</span>
              <input
                type="time"
                aria-label="夜间宵禁结束时间"
                className="text-input mono"
                style={{ width: 112, height: 30, fontSize: 12 }}
                value={config.curfew.end}
                onChange={(e) => {
                  if (parseClockMinutes(e.target.value) < 0) return;
                  void onUpdateConfig(
                    { ...config, curfew: { ...config.curfew, end: e.target.value } },
                    '调整夜间宵禁结束时间',
                    config.curfew.weekdayStart === config.curfew.weekendStart
                      ? `${config.curfew.weekdayStart}–${e.target.value}`
                      : `工作日 ${config.curfew.weekdayStart} / 周末 ${config.curfew.weekendStart}–${e.target.value}`,
                  ).catch(() => {});
                }}
              />
            </label>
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
              </div>
              <div className="ribbon-track">
                {curfewSegments.map((seg, i) => (
                  <div
                    key={i}
                    className="ribbon-segment"
                    style={{ left: `${seg.left}%`, width: `${seg.width}%`, background: 'var(--crimson)' }}
                  >
                    {seg.width > 12 ? `${curfewStartDisplay}–${config.curfew.end}` : ''}
                  </div>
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
                      >
                        {seg.width > 10 ? `${group.start}–${group.end} · ${group.minutes}m` : ''}
                      </div>
                    ))}
                    <div className="ribbon-needle" style={{ left: `${needlePercent}%` }} />
                  </div>
                </div>
              );
            })}
          </div>

          {showSimulator && (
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
          )}
        </div>
      </section>

      <div hidden={category === 0}>
        {/* 2. App Window Control */}
        <section className="card" hidden={category !== 1}>
          <div className="card-header">
            <h2 className="card-title">
              <Layers size={17} />
              应用窗口管控
            </h2>
            {!isRemoteManaged && (
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-expanded={showNewGroupForm}
                  onClick={() => setShowNewGroupForm((v) => !v)}
                >
                  {showNewGroupForm ? <X size={13} /> : <Plus size={13} />}
                  {showNewGroupForm ? '收起' : '新建应用组'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void onUpdateConfig(
                      { ...config, mode: config.mode === 'whitelist' ? 'blacklist' : 'whitelist' },
                      '切换基础模式',
                      config.mode === 'whitelist' ? '改为黑名单模式' : '改为白名单模式',
                    ).catch(() => {})
                  }
                >
                  {config.mode === 'whitelist' ? '共享额度模式' : '仅拦截指定应用'}
                </button>
              </div>
            )}
          </div>

          {config.mode === 'whitelist' ? (
            <div className="app-list-editor-card">
              <div className="app-list-editor-head">
                <div style={{ minWidth: 0 }}>
                  <strong style={{ fontSize: 13.5 }}>其他应用与网站每天共享 {config.dailyLimitMinutes} 分钟</strong>
                </div>
                {!isRemoteManaged && (
                  <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                    {[-5, 5].map((delta) => (
                      <button
                        key={delta}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          const dailyLimitMinutes = Math.min(1440, Math.max(0, config.dailyLimitMinutes + delta));
                          void onUpdateConfig({ ...config, dailyLimitMinutes }, '调整共享额度', `每日 ${dailyLimitMinutes} 分钟`).catch(() => {});
                        }}
                      >
                        {delta > 0 ? '+5m' : '-5m'}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="app-list-subhead">
                <span className="field-label">
                  不限时应用白名单（{config.allowed.length} 个）
                </span>
                {!isRemoteManaged && onListWindows && runtime.isDesktop && (
                  <button
                    type="button"
                    className="text-link"
                    style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    onClick={() => void toggleWindowPicker('allowed')}
                  >
                    <Monitor size={12} />
                    {windowPickerScope === 'allowed' ? '收起已开窗口' : '从打开窗口选'}
                  </button>
                )}
              </div>

              <div className="domain-list-wrap">
                {config.allowed.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加不限时应用</span>
                )}
                {config.allowed.map((app) => (
                  <span key={app} className="domain-pill allow" title={app}>
                    {formatAppLabel(app)}
                    {!isRemoteManaged && (
                      <button
                        type="button"
                        aria-label={`移除不限时应用 ${app}`}
                        onClick={() => handleRemoveAllowedApp(app)}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>

              {!isRemoteManaged && windowPickerScope === 'allowed' && (
                <div className="window-quick-pick">
                  {visibleWindowProcs.filter((p) => !config.allowed.includes(p)).length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>没有可新增的打开窗口</span>
                  ) : (
                    visibleWindowProcs
                      .filter((p) => !config.allowed.includes(p))
                      .map((proc) => (
                        <button
                          key={proc}
                          type="button"
                          className="pill-choice sm"
                          title={proc}
                          onClick={() => handleAddAllowedApp(proc)}
                        >
                          + {formatAppLabel(proc)}
                        </button>
                      ))
                  )}
                </div>
              )}

              {!isRemoteManaged && (
                <form
                  style={{ display: 'flex', gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddAllowedApp(newAllowedApp);
                  }}
                >
                  <input
                    className="text-input mono"
                    style={{ height: 32, fontSize: 12 }}
                    placeholder="添加不限时进程名，例如 obsidian、notion"
                    value={newAllowedApp}
                    onChange={(e) => setNewAllowedApp(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                    <Plus size={13} />
                    添加
                  </button>
                </form>
              )}
            </div>
          ) : (
            <div className="app-list-editor-card">
              <div className="app-list-subhead">
                <span className="field-label">
                  受限应用列表（黑名单模式 · {config.patterns.length} 个）
                </span>
                {!isRemoteManaged && onListWindows && runtime.isDesktop && (
                  <button
                    type="button"
                    className="text-link"
                    style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    onClick={() => void toggleWindowPicker('patterns')}
                  >
                    <Monitor size={12} />
                    {windowPickerScope === 'patterns' ? '收起已开窗口' : '从打开窗口选'}
                  </button>
                )}
              </div>

              <div className="domain-list-wrap">
                {config.patterns.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加受限应用</span>
                )}
                {config.patterns.map((app) => (
                  <span key={app} className="domain-pill block" title={app}>
                    {formatAppLabel(app)}
                    {!isRemoteManaged && (
                      <button
                        type="button"
                        aria-label={`移除受限应用 ${app}`}
                        onClick={() => handleRemovePatternApp(app)}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>

              {!isRemoteManaged && windowPickerScope === 'patterns' && (
                <div className="window-quick-pick">
                  {visibleWindowProcs.filter((p) => !config.patterns.includes(p)).length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>没有可新增的打开窗口</span>
                  ) : (
                    visibleWindowProcs
                      .filter((p) => !config.patterns.includes(p))
                      .map((proc) => (
                        <button
                          key={proc}
                          type="button"
                          className="pill-choice sm"
                          title={proc}
                          onClick={() => handleAddPatternApp(proc)}
                        >
                          + {formatAppLabel(proc)}
                        </button>
                      ))
                  )}
                </div>
              )}

              {!isRemoteManaged && (
                <form
                  style={{ display: 'flex', gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddPatternApp(newPatternApp);
                  }}
                >
                  <input
                    className="text-input mono"
                    style={{ height: 32, fontSize: 12 }}
                    placeholder="添加受限进程名，例如 steam、discord"
                    value={newPatternApp}
                    onChange={(e) => setNewPatternApp(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                    <Plus size={13} />
                    添加
                  </button>
                </form>
              )}
            </div>
          )}
          {!isRemoteManaged && showNewGroupForm && (
            <form
              className="inline-group-form"
              onSubmit={(e) => {
                e.preventDefault();
                handleCreateGroup();
              }}
            >
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <input
                  className="text-input"
                  style={{ height: 34, fontSize: 12.5 }}
                  aria-label="应用分组名称"
                  placeholder="分组名称，如：游戏与娱乐"
                  value={newGroupLabel}
                  onChange={(e) => setNewGroupLabel(e.target.value)}
                />
                <input
                  className="text-input mono"
                  style={{ height: 34, fontSize: 12.5 }}
                  aria-label="应用分组进程名列表"
                  placeholder="进程名，如 steam, wechat"
                  value={newGroupApps}
                  onChange={(e) => setNewGroupApps(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>允许时段</span>
                <input
                  type="time"
                  aria-label="新应用组允许开始时间"
                  className="text-input mono"
                  style={{ width: 108, height: 32, fontSize: 12 }}
                  value={newGroupStart}
                  onChange={(e) => setNewGroupStart(e.target.value)}
                />
                <span>–</span>
                <input
                  type="time"
                  aria-label="新应用组允许结束时间"
                  className="text-input mono"
                  style={{ width: 108, height: 32, fontSize: 12 }}
                  value={newGroupEnd}
                  onChange={(e) => setNewGroupEnd(e.target.value)}
                />
                <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>日上限(m)</span>
                <input
                  type="number"
                  min={0}
                  max={1440}
                  aria-label="新应用组每日上限分钟数"
                  className="text-input mono"
                  style={{ width: 76, height: 32, fontSize: 12 }}
                  value={newGroupMinutes}
                  onChange={(e) => setNewGroupMinutes(Number(e.target.value))}
                />
                <button type="submit" className="btn btn-primary btn-sm" style={{ marginLeft: 'auto' }}>
                  保存应用组
                </button>
              </div>
            </form>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {config.appGroups.length === 0 && (
              <div className="empty-subtle-box">
                <span>尚未配置任何应用管控分组</span>
                {!isRemoteManaged && !showNewGroupForm && (
                  <button type="button" className="btn btn-sm" onClick={() => setShowNewGroupForm(true)}>
                    <Plus size={13} />
                    添加应用组
                  </button>
                )}
              </div>
            )}
            {config.appGroups.map((group) => {
              const { cap, used, balance } = groupBudget(group, activeGrant, policyDigest);
              const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100;
              const isEditing = !isRemoteManaged && editingGroupId === group.id;
              const groupPickerScope = `group:${group.id}`;

              return (
                <div key={group.id} className="group-item">
                  <div className="group-top">
                    <div className="group-name">
                      <span className="group-swatch" style={{ background: group.color }} />
                      <span>{group.label}</span>
                    </div>
                    <span className="mono" style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {group.start}–{group.end} · {Math.floor(used)}/{cap}m
                      {balance > 0 && ` · 加时余 ${Math.ceil(balance)}m`}
                    </span>
                  </div>

                  <div className="group-bar-track">
                    <div className="group-bar-fill" style={{ width: `${pct}%`, background: group.color }} />
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <div className="group-apps-row">
                      {group.apps.length === 0 && (
                        <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>分组内暂无应用</span>
                      )}
                      {group.apps.map((app) => (
                        <span key={app} className="code-tag code-tag-editable" title={app}>
                          <span>{formatAppLabel(app)}</span>
                          {!isRemoteManaged && (
                            <button
                              type="button"
                              aria-label={`从 ${group.label} 移除 ${app}`}
                              onClick={() => handleRemoveGroupApp(group, app)}
                            >
                              <X size={10} />
                            </button>
                          )}
                        </span>
                      ))}
                    </div>

                    {isRemoteManaged ? (
                      <button
                        className="btn btn-sm"
                        onClick={() => onAskGuardian(`我想申请调整「${group.label}」的使用时间`)}
                      >
                        申请调整
                      </button>
                    ) : (
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className={`btn btn-sm ${isEditing ? 'btn-primary' : ''}`}
                          title="编辑分组应用与时段"
                          onClick={() => {
                            setEditingGroupId(isEditing ? null : group.id);
                            setNewGroupMemberApp('');
                          }}
                        >
                          <Pencil size={12} />
                          {isEditing ? '完成' : '编辑'}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => handleGroupMinutesChange(group, -5)}>
                          -5m
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => handleGroupMinutesChange(group, 5)}>
                          +5m
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="删除应用组"
                          aria-label={`删除应用组 ${group.label}`}
                          onClick={() => handleDeleteGroup(group)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    )}
                  </div>

                  {isEditing && (
                    <div className="group-inline-editor">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>允许时段</span>
                        <input
                          type="time"
                          aria-label={`${group.label} 允许开始时间`}
                          className="text-input mono"
                          style={{ width: 106, height: 30, fontSize: 12 }}
                          value={group.start}
                          onChange={(e) => handleGroupWindowChange(group, 'start', e.target.value)}
                        />
                        <span style={{ color: 'var(--ink-tertiary)' }}>–</span>
                        <input
                          type="time"
                          aria-label={`${group.label} 允许结束时间`}
                          className="text-input mono"
                          style={{ width: 106, height: 30, fontSize: 12 }}
                          value={group.end}
                          onChange={(e) => handleGroupWindowChange(group, 'end', e.target.value)}
                        />
                        {onListWindows && runtime.isDesktop && (
                          <button
                            type="button"
                            className="text-link"
                            style={{ marginLeft: 'auto', fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                            onClick={() => void toggleWindowPicker(groupPickerScope)}
                          >
                            <Monitor size={12} />
                            {windowPickerScope === groupPickerScope ? '收起已开窗口' : '从打开窗口选'}
                          </button>
                        )}
                      </div>

                      {windowPickerScope === groupPickerScope && (
                        <div className="window-quick-pick">
                          {visibleWindowProcs.filter((p) => !group.apps.includes(p)).length === 0 ? (
                            <span style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>没有可新增的打开窗口</span>
                          ) : (
                            visibleWindowProcs
                              .filter((p) => !group.apps.includes(p))
                              .map((proc) => (
                                <button
                                  key={proc}
                                  type="button"
                                  className="pill-choice sm"
                                  title={proc}
                                  onClick={() => handleAddGroupApp(group, proc)}
                                >
                                  + {formatAppLabel(proc)}
                                </button>
                              ))
                          )}
                        </div>
                      )}

                      <form
                        style={{ display: 'flex', gap: 8 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleAddGroupApp(group, newGroupMemberApp);
                        }}
                      >
                        <input
                          className="text-input mono"
                          style={{ height: 32, fontSize: 12 }}
                          placeholder="输入进程名加入该分组，例如 discord"
                          value={newGroupMemberApp}
                          onChange={(e) => setNewGroupMemberApp(e.target.value)}
                        />
                        <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                          <Plus size={13} />
                          加入分组
                        </button>
                      </form>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* 3. Browser Website Control */}
        <section className="card" hidden={category !== 2}>
          <div className="card-header">
            <h2 className="card-title">
              <Globe size={17} />
              浏览器网页管控
            </h2>
            <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : ''}`}>
              {runtime.extensionConnected ? '扩展守护中 ✓' : '扩展未连接'}
            </span>
          </div>

          <div className="domain-group">
            <div>
              <div className="field-label" style={{ marginBottom: 6 }}>
                始终允许的学习与工作网站
              </div>
              <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                {config.allowedDomains.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                )}
                {config.allowedDomains.map((d) => (
                  <span key={d} className="domain-pill allow">
                    {d}
                    {!isRemoteManaged && (
                      <button type="button" aria-label={`移除 ${d}`} onClick={() => handleRemoveDomain('allowed', d)}>
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!isRemoteManaged && (
                <form
                  style={{ display: 'flex', gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddDomain('allowed', newAllowDomain);
                  }}
                >
                  <input
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    placeholder="添加允许网站，例如 docs.python.org"
                    value={newAllowDomain}
                    onChange={(e) => setNewAllowDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    允许
                  </button>
                </form>
              )}
            </div>

            <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
              <div className="field-label" style={{ marginBottom: 6 }}>
                助手联络域名（宵禁期间仍可访问）
              </div>
              <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                {assistantDomains.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未配置</span>
                )}
                {assistantDomains.map((d) => (
                  <span key={d} className="domain-pill assistant">
                    {d}
                    {!isRemoteManaged && (
                      <button type="button" aria-label={`移除 ${d}`} onClick={() => handleRemoveDomain('assistant', d)}>
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!isRemoteManaged && (
                <form
                  style={{ display: 'flex', gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddDomain('assistant', newAssistantDomain);
                  }}
                >
                  <input
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    placeholder="添加助手联络域名，例如 assistant.example.com"
                    value={newAssistantDomain}
                    onChange={(e) => setNewAssistantDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    添加
                  </button>
                </form>
              )}
            </div>

            <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
              <div className="field-label" style={{ marginBottom: 6 }}>
                专注期间暂缓打开的网站
              </div>
              <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                {config.blockedDomains.length === 0 && (
                  <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                )}
                {config.blockedDomains.map((d) => (
                  <span key={d} className="domain-pill block">
                    {d}
                    {!isRemoteManaged && (
                      <button type="button" aria-label={`移除 ${d}`} onClick={() => handleRemoveDomain('blocked', d)}>
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!isRemoteManaged && (
                <form
                  style={{ display: 'flex', gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddDomain('blocked', newBlockDomain);
                  }}
                >
                  <input
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    placeholder="添加暂缓网站，例如 bilibili.com"
                    value={newBlockDomain}
                    onChange={(e) => setNewBlockDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    暂缓
                  </button>
                </form>
              )}
            </div>

            <div style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <button
                type="button"
                className="text-link"
                aria-expanded={showAdvancedDomains}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={() => setShowAdvancedDomains((v) => !v)}
              >
                {showAdvancedDomains ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                {showAdvancedDomains ? '收起高级例外规则' : '高级：内嵌视频帧与窗口标题例外'}
              </button>

              {showAdvancedDomains && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div>
                    允许内嵌帧域名（如课程页内嵌视频）：
                    <span className="mono"> {config.allowedFrameDomains.join(', ') || '无'}</span>
                  </div>
                  <div>
                    窗口标题兜底关键词：
                    <span className="mono"> {config.allowedTitles.join(', ') || '无'}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
