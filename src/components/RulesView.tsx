import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Clock,
  Globe,
  Layers,
  Lock,
  ShieldCheck, Undo2, LoaderCircle, FilePenLine,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import '../styles/ruleEditor.css';
import { ruleChanges } from '../engine/ruleChanges';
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
  revision?: number;
  remoteReadOnly?: boolean;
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
  config: live,
  revision,
  remoteReadOnly,
  runtime,
  activeGrant,
  policyDigest,
  nowMs,
  onListWindows,
  onUpdateConfig: sign,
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

  const isRemoteManaged = runtime.authorityMode === 'external_pa' ||
    (runtime.connectionMode === 'remote' && remoteReadOnly === true);
  const [draft, setDraft] = useState<{ digest?: string; base: PolicyConfig; steps: PolicyConfig[] }>();
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [signed, setSigned] = useState(false);
  const [invalid, setInvalid] = useState<{ field: string; message: string }>();
  const reject = (field: string, message: string) => setInvalid({ field, message });
  const feedback = (field: string) => invalid?.field === field && (
    <span className="rule-feedback" id="rule-feedback" role="alert">{invalid.message}</span>
  );
  useEffect(() => {
    if (!signed) return;
    const timer = window.setTimeout(() => setSigned(false), 3200);
    return () => window.clearTimeout(timer);
  }, [signed]);

  const stale = draft && (draft.digest !== policyDigest || isRemoteManaged);
  const config = !stale && draft ? draft.steps[draft.steps.length - 1] : live;
  const changes = draft && !stale ? ruleChanges(draft.base, config) : [];
  const canSign = Boolean(runtime.signatureValid && policyDigest && !stale && !saving && changes.length);

  function resetDraft() {
    setInvalid(undefined);
    setDraft(undefined);
    setReview(false);
    setError('');
  }

  function stage(next: PolicyConfig) {
    if (saving || stale || isRemoteManaged) return;
    setInvalid(undefined);
    setSigned(false);
    const base = draft?.base ?? live;
    if (!ruleChanges(base, next).length) return resetDraft();
    setError('');
    setDraft({ base, digest: policyDigest, steps: [...(draft?.steps ?? []).slice(-49), next] });
  }

  async function commit() {
    if (!canSign) return;
    setSaving(true);
    setError('');
    try {
      await sign(config, '守护规则已重新签名', changes.join(' · '));
      resetDraft();
      setSigned(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : '签名失败，请重试';
      setError(runtime.connectionMode === 'remote' && message.includes('远程数字家长托管')
        ? '远程服务器拒绝签名，草稿已保留。请更新服务器并确认已允许设备编辑规则。'
        : message);
    } finally {
      setSaving(false);
    }
  }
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
    stage(nextConfig);
  };

  const assistantDomains = config.assistantDomains ?? [];

  const handleAddDomain = (target: 'allowed' | 'assistant' | 'blocked', raw: string) => {
    const clean = normalizeDomainInput(raw);
    if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) {
      return reject(target, '请输入有效域名，例如 example.com');
    }
    if (target === 'allowed') {
      if (config.allowedDomains.includes(clean)) return reject(target, '该域名已在此清单中');
      stage({
        ...config,
        blockedDomains: config.blockedDomains.filter((d) => d !== clean),
        allowedDomains: [...config.allowedDomains, clean],
      });
      setNewAllowDomain('');
    } else if (target === 'assistant') {
      if (assistantDomains.includes(clean)) return reject(target, '该域名已在此清单中');
      stage({
        ...config,
        blockedDomains: config.blockedDomains.filter((d) => d !== clean),
        assistantDomains: [...assistantDomains, clean],
      });
      setNewAssistantDomain('');
    } else {
      if (config.blockedDomains.includes(clean)) return reject(target, '该域名已在此清单中');
      stage({
        ...config,
        allowedDomains: config.allowedDomains.filter((d) => d !== clean),
        assistantDomains: assistantDomains.filter((d) => d !== clean),
        blockedDomains: [...config.blockedDomains, clean],
      });
      setNewBlockDomain('');
    }
  };

  const handleRemoveDomain = (target: 'allowed' | 'assistant' | 'blocked', domain: string) => {
    if (target === 'allowed') {
      stage({ ...config, allowedDomains: config.allowedDomains.filter((d) => d !== domain) });
    } else if (target === 'assistant') {
      stage({ ...config, assistantDomains: assistantDomains.filter((d) => d !== domain) });
    } else {
      stage({ ...config, blockedDomains: config.blockedDomains.filter((d) => d !== domain) });
    }
  };

  const handleCreateGroup = () => {
    const label = newGroupLabel.trim();
    const apps = Array.from(
      new Set(
        newGroupApps
          .split(/[,，\s]+/)
          .map((s) => normalizeProcessName(s))
          .filter(Boolean),
      ),
    );
    if (!label) return reject('label', '请填写应用组名称');
    if (!apps.length) return reject('members', '请至少输入一个应用进程名，例如 steam');
    const protectedApp = apps.find(p => RECOGNIZED_BROWSERS.has(p) || PROTECTED_SYSTEM_PROCS.has(p));
    if (protectedApp) return reject('members', `请移除 ${protectedApp}，浏览器和系统进程不能加入受限组`);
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
      appGroups: [...config.appGroups.map(g => ({
        ...g, apps: g.apps.filter(a => !appSet.has(normalizeProcessName(a))),
      })), nextGroup],
    };
    stage(nextConfig);
    setNewGroupLabel('');
    setNewGroupApps('');
    setShowNewGroupForm(false);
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
    stage(nextConfig);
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

  const handleAddAllowedApp = (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('allowApp', '请输入进程名，例如 obsidian');
    const alreadyAllowed = config.allowed.some((a) => normalizeProcessName(a) === clean);
    const inAnyGroup = config.appGroups.some((g) => g.apps.some((a) => normalizeProcessName(a) === clean));
    const inPatterns = config.patterns.some((p) => normalizeProcessName(p) === clean);
    if (alreadyAllowed && !inAnyGroup && !inPatterns) return reject('allowApp', '该应用已在不限时清单中');
    stage({
      ...config,
      allowed: alreadyAllowed ? config.allowed : [...config.allowed, clean],
      patterns: config.patterns.filter((p) => normalizeProcessName(p) !== clean),
      appGroups: config.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => normalizeProcessName(a) !== clean),
      })),
    });
    setNewAllowedApp('');
  };

  const handleRemoveAllowedApp = (app: string) => {
    stage({ ...config, allowed: config.allowed.filter((a) => a !== app) });
  };

  const handleAddPatternApp = (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('pattern', '请输入进程名，例如 steam');
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      return reject('pattern', '浏览器和系统进程不能加入受限清单');
    }
    if (config.patterns.some(p => normalizeProcessName(p) === clean)) {
      return reject('pattern', '该应用已在清单中');
    }
    stage({
      ...config,
      allowed: config.allowed.filter((a) => normalizeProcessName(a) !== clean),
      patterns: [...config.patterns, clean],
    });
    setNewPatternApp('');
  };

  const handleRemovePatternApp = (app: string) => {
    stage({ ...config, patterns: config.patterns.filter((p) => p !== app) });
  };

  const handleAddGroupApp = (group: AppGroup, raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('member', '请输入进程名，例如 steam');
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      return reject('member', '浏览器和系统进程不能加入受限清单');
    }
    if (group.apps.some(p => normalizeProcessName(p) === clean)) {
      return reject('member', '该应用已在清单中');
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
    stage(nextConfig);
    setNewGroupMemberApp('');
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
    stage(nextConfig);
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
    stage(nextConfig);
  };

  const success = signed && !draft && runtime.signatureValid && Boolean(policyDigest);
  const expanded = Boolean(review && !stale && draft);
  const [category, setCategory] = useState(0);
  const categories = [['时间安排', Clock], ['应用分组', Layers], ['网站访问', Globe]] as const;
  return (
    <div className="rule-pages">
      <header className="rule-console" data-signed={success}>
        <div className="rule-status">
          <div className="rule-identity" role="status">
            <span className="rule-seal" key={success ? 'signed' : 'status'}>
              {saving ? <LoaderCircle className="rule-spin" /> : isRemoteManaged ? <Lock /> :
                draft || !runtime.signatureValid ? <FilePenLine /> : <ShieldCheck />}
            </span>
            <div>
              <strong>{saving ? '正在签名并验证…' : stale ? '规则已更新，请重新编辑' :
                success ? '已签名并生效' : draft ? `草稿 · ${changes.length} 项变更` : isRemoteManaged ?
                  (runtime.authorityMode === 'external_pa' ? '需由 Personal Agent 签名' : '服务器已关闭设备编辑') :
                '编辑守护规则'}</strong>
              <small>{!runtime.signatureValid || !policyDigest ? '签名未验证，暂时无法提交' :
                draft && !stale ? `签名前仍执行第 ${revision} 版` :
                `已验签 · 第 ${revision} 版 · ${policyDigest.slice(0, 10)}`}</small>
            </div>
          </div>
          {draft ? (
            <div className="rule-actions">
              {!stale && <button className="btn btn-sm" disabled={saving} onClick={() => {
                if (draft.steps.length === 1) return resetDraft();
                setDraft({ ...draft, steps: draft.steps.slice(0, -1) });
                setError('');
              }}><Undo2 size={14}/>撤销</button>}
              <button className="btn btn-ghost btn-sm" disabled={saving} onClick={resetDraft}>放弃草稿</button>
              {!stale && <button className="btn btn-primary btn-sm" disabled={saving}
                aria-expanded={expanded} aria-controls="rule-review" onClick={() => setReview(!review)}>
                {review ? '继续编辑' : '核对变更'}<ChevronDown size={14}/>
              </button>}
            </div>
          ) : isRemoteManaged ? (
            <button className="btn btn-primary btn-sm"
              onClick={() => onAskGuardian('我想调整一下应用组或休息时段，可以帮我看下吗？')}>
              <MessageSquare size={14}/>申请调整
            </button>
          ) : <span className="rule-hint">
            {runtime.connectionMode === 'remote' ? '可直接编辑，服务器签名并由本机验签后生效' : '可跨分类编辑，核对后统一签名'}
          </span>}
        </div>
        <div className="rule-fold" id="rule-review" data-open={expanded} inert={!expanded}>
          <div className="rule-review">
            <ol>{changes.map((line, i) => <li key={i}>{line}</li>)}</ol>
            {activeGrant && <p>重新签名会结束当前应用组加时。</p>}
            {error && <p role="alert">{error}</p>}
            <button className="btn btn-primary" disabled={!canSign} onClick={commit}>
              <ShieldCheck size={16}/>{saving ? '正在签名…' : '签名并应用'}
            </button>
          </div>
        </div>
      </header>
      <div className="rule-body" onInput={() => setInvalid(undefined)} inert={saving || Boolean(stale)}>
      <nav className="rule-selector" aria-label="规则类别">
        <span className="rule-cursor" aria-hidden="true"
          style={{ transform: `translateX(calc(${category * 100}% + ${category * 6}px))` }} />
        {categories.map(([label, Icon], i) => (
          <button key={label} aria-pressed={category === i} onClick={() => { setCategory(i); setInvalid(undefined); }}>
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
                style={{ width: 112, height: 30, fontSize: 12 }}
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
                style={{ width: 112, height: 30, fontSize: 12 }}
                value={config.curfew.end}
                onChange={(e) => {
                  if (parseClockMinutes(e.target.value) < 0) return;
                  stage({ ...config, curfew: { ...config.curfew, end: e.target.value } });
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
                <small>{config.curfew.enabled ? `${curfewStartDisplay}–${config.curfew.end}` : '未开启'}</small>
              </div>
              <div className="ribbon-track">
                {curfewSegments.map((seg, i) => (
                  <div
                    key={i}
                    className="ribbon-segment"
                    style={{ left: `${seg.left}%`, width: `${seg.width}%`, background: 'var(--crimson)' }} />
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
                    <small>{group.start}–{group.end}</small>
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
                        }} />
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
                    stage({ ...config, mode: config.mode === 'whitelist' ? 'blacklist' : 'whitelist' })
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
                          stage({ ...config, dailyLimitMinutes });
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
                    aria-invalid={invalid?.field === 'allowApp'}
                    aria-describedby={invalid?.field === 'allowApp' ? 'rule-feedback' : undefined}
                    value={newAllowedApp}
                    onChange={(e) => setNewAllowedApp(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                    <Plus size={13} />
                    添加
                  </button>
                  {feedback('allowApp')}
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
                    aria-invalid={invalid?.field === 'pattern'}
                    aria-describedby={invalid?.field === 'pattern' ? 'rule-feedback' : undefined}
                    value={newPatternApp}
                    onChange={(e) => setNewPatternApp(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                    <Plus size={13} />
                    添加
                  </button>
                  {feedback('pattern')}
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
                  maxLength={40}
                  aria-invalid={invalid?.field === 'label'}
                  aria-describedby={invalid?.field === 'label' ? 'rule-feedback' : undefined}
                  value={newGroupLabel}
                  onChange={(e) => setNewGroupLabel(e.target.value)}
                />
                <input
                  className="text-input mono"
                  style={{ height: 34, fontSize: 12.5 }}
                  aria-label="应用分组进程名列表"
                  placeholder="进程名，如 steam, wechat"
                  aria-invalid={invalid?.field === 'members'}
                  aria-describedby={invalid?.field === 'members' ? 'rule-feedback' : undefined}
                  value={newGroupApps}
                  onChange={(e) => setNewGroupApps(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>允许时段</span>
                <input
                  type="time"
                  required
                  aria-label="新应用组允许开始时间"
                  className="text-input mono"
                  style={{ width: 108, height: 32, fontSize: 12 }}
                  value={newGroupStart}
                  onChange={(e) => setNewGroupStart(e.target.value)}
                />
                <span>–</span>
                <input
                  type="time"
                  required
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
              {feedback('label')}
              {feedback('members')}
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
                      <label className="rule-budget">
                        每日额度
                        <input type="range" min={0} max={1440} step={5} value={group.minutes}
                          onChange={e => handleGroupMinutesChange(group, Number(e.target.value) - group.minutes)} />
                        <output>{group.minutes} 分钟</output>
                      </label>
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
                          aria-invalid={invalid?.field === 'member'}
                          aria-describedby={invalid?.field === 'member' ? 'rule-feedback' : undefined}
                          value={newGroupMemberApp}
                          onChange={(e) => setNewGroupMemberApp(e.target.value)}
                        />
                        <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                          <Plus size={13} />
                          加入分组
                        </button>
                        {feedback('member')}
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
                    aria-invalid={invalid?.field === 'allowed'}
                    aria-describedby={invalid?.field === 'allowed' ? 'rule-feedback' : undefined}
                    value={newAllowDomain}
                    onChange={(e) => setNewAllowDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    允许
                  </button>
                  {feedback('allowed')}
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
                    aria-invalid={invalid?.field === 'assistant'}
                    aria-describedby={invalid?.field === 'assistant' ? 'rule-feedback' : undefined}
                    value={newAssistantDomain}
                    onChange={(e) => setNewAssistantDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    添加
                  </button>
                  {feedback('assistant')}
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
                    aria-invalid={invalid?.field === 'blocked'}
                    aria-describedby={invalid?.field === 'blocked' ? 'rule-feedback' : undefined}
                    value={newBlockDomain}
                    onChange={(e) => setNewBlockDomain(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    <Plus size={13} />
                    暂缓
                  </button>
                  {feedback('blocked')}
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
    </div>
  );
}
