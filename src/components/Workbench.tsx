import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  BookOpen,
  Clock,
  Compass,
  Home,
  LifeBuoy,
  Minus,
  Moon,
  Plus,
  Play,
  Pause,
  Search,
  Settings,
  Sun,
  Users,
  Inbox,
  MessageSquare,
  ShieldCheck,
  X,
} from 'lucide-react';
import { groupFinderItems, type FinderGroupId } from '../engine/finderModel';
import { devDesktopBridge, hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import { FOCUS_STYLES, hasProgress, timerVerb, TIMER_MODE_META, type FocusStyle, type Timer, type TimerAction } from '../engine/focusTimer';
import type { LauncherMood, LauncherState } from '../engine/launcher';
import { Orbit } from './Orbit';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';
import type { NavTab, DesktopRuntimeStatus, PolicyConfig } from '../types';
import { decisionLabel, matchRecord, requestTargets, targetLabel, type Desk } from '../engine/guardianDesk';
import type { SettingsTab } from './SettingsDrawer';
import { features, featureIds, matchesFeature, type Feature } from '../engine/exploration';
import { tourLive } from '../engine/tourLive';

type Props = {
  update?: LauncherState['update'];
  openQuota: () => void;
  openUpdates: () => void;
  page: NavTab | null;
  go: (page: NavTab | null) => void;
  local: boolean;
  needsSetup: boolean;
  runtime: DesktopRuntimeStatus;
  settings: (tab: SettingsTab) => void;
  explore: (id?: Feature) => void;
  rescue: () => void;
  theme: () => void;
  night: boolean;
  timer: Timer;
  actOnTimer: (action: TimerAction) => void;
  clock: string;
  pending: number;
  modal: boolean;
  desk: Desk;
  config: PolicyConfig;
  focus: number;
  rounds: number;
  goalUnread: boolean;
  celebrating?: boolean;
  absorbPulse?: number;
  tasks: number;
  emergency: boolean;
  connected: boolean;
  progress: number;
};

export function GuardianOrbit(p: Props) {
  const { page, local, runtime, desk, go, settings } = p;
  const { data, peers, choose } = desk;
  const [query, search] = useState('');
  const [index, select] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const finderBackdrop = useDialogBackdrop(() => { closeDialog(dialog.current); });
  const now = Date.now();
  const rows = data?.history ?? [];
  const awaiting = data?.ruleProposals?.filter(r => r.status === 'pending' && r.from === 'agent').length ?? 0;
  const confirming = rows.some(r => r.own && r.decision === 'need_info' && (r.confirmExpiresAt ?? 0) > now);
  const missing = rows.filter((r) => r.own && !r.supplementedAt && r.decision === 'need_info' && r.expires > now);
  const pending = desk.busy || rows.some((r) => r.decision === 'pending');
  const pairing = peers?.pending.filter((r) => r.status === 'pending' && r.expires > now).length || 0;
  const amount = data ? '额外可用 ' + data.remaining + ' / ' + data.daily + ' 分钟' : '正在读取额度';
  const partner = () => settings('companion');
  const settingsPage = () => settings('guardian');
  const showPeers = local && runtime.connectionMode === 'local';
  const bad =
    !runtime.signatureValid ||
    !runtime.serverOnline ||
    (runtime.isDesktop && !runtime.watcherReady) ||
    !!desk.failure;
  const status = !runtime.signatureValid
    ? '验签异常'
    : p.emergency
      ? '应急放行中'
      : !runtime.serverOnline
        ? '服务未连接'
        : runtime.isDesktop && !runtime.watcherReady
          ? '执行器未就绪'
          : desk.failure
            ? '审批服务不可用'
            : data?.fresh === false
              ? '用量待同步'
              : pending
                ? '正在审批'
                : pairing
                  ? '助手待确认'
                  : awaiting ? '规则待确认' : confirming ? '助手待确认' : missing.length
                    ? '等待补充'
                    : !local && !p.connected
                      ? '待配置守护者'
                      : p.pending ? '待确认' : '守护中';
  const latest = rows[0];
  const approvalMethod = '外部助手确认';
  const partial = latest?.decision === 'partial' && latest.decidedAt && now - latest.decidedAt < 12000;
  const tone = bad
    ? 'fault'
    : p.emergency
      ? 'attention'
      : pending
        ? 'pending'
        : pairing || awaiting || missing.length || p.pending || data?.fresh === false
          ? 'attention'
          : partial
            ? 'partial'
            : p.timer.endsAt
              ? 'focus'
              : data && data.remaining <= 5
                ? 'low'
                : 'normal';
  const mood: LauncherMood = p.celebrating
    ? 'happy'
    : bad || tone === 'attention'
      ? 'alert'
      : p.timer.endsAt
        ? 'focus'
        : p.night
          ? 'sleepy'
          : 'calm';
  const remaining = !bad && data?.fresh ? data.remaining : null;
  const [finding, setFinding] = useState(false);
  useEffect(() => {
    const nextState = {
      tone, status, timer: p.timer, tasks: p.tasks, focus: p.focus, local, remaining,
      night: p.night, update: p.update, modal: p.modal || finding, rounds: p.rounds, goalUnread: p.goalUnread, mood,
    } as const;
    void window.vigilDesktop?.setOrbState?.(nextState);
    devDesktopBridge?.setOrbState(nextState);
  }, [tone, status, p.timer, p.tasks, p.focus, local, remaining, p.night, p.modal, finding, p.rounds, p.goalUnread, mood, p.update]);
  useEffect(() => () => {
    void window.vigilDesktop?.setOrbState?.(null);
    devDesktopBridge?.setOrbState(null);
  }, []);
  const showRequest = (app = '', key = '') => {
    choose(app, key);
    go('guardian');
  };
  const links: Array<{ name: string; icon: typeof Home; group: FinderGroupId; run: () => void }> = [
    { name: '返回悬浮球', icon: Home, group: 'nav', run: () => go(null) },
    { name: '今日专注', icon: Clock, group: 'nav', run: () => go('today') },
    {
      name: timerVerb(p.timer) + (p.timer.kind && p.timer.mode === 'focus' ? FOCUS_STYLES[p.timer.kind] : TIMER_MODE_META[p.timer.mode].label) + '计时',
      icon: p.timer.endsAt ? Pause : Play,
      group: 'action',
      run: () => p.actOnTimer(p.timer.endsAt ? 'pause' : 'start'),
    },
    ...(!hasProgress(p.timer) ? (Object.keys(FOCUS_STYLES) as FocusStyle[]).map(kind => ({
      name: '今日专注 · ' + FOCUS_STYLES[kind], icon: Clock, group: 'action' as const,
      run: () => {
        if ((p.timer.kind ?? 'pomodoro') !== kind) p.actOnTimer(kind);
        go('today');
      },
    })) : []),
    { name: local || p.needsSetup ? '申请与审批记录' : '守护对话', icon: Inbox, group: 'nav', run: () => go('guardian') },
    ...(local ? [{ name: '新申请', icon: Plus, group: 'action' as const, run: () => showRequest() }] : []),
    ...(showPeers ? [{ name: '外部助手 · 邀请与连接', icon: Users, group: 'nav' as const, run: partner }] : []),
    { name: '守护规则', icon: Compass, group: 'nav', run: () => go('rules') },
    { name: '专注回顾', icon: Activity, group: 'nav', run: () => go('review') },
    { name: '偏好设置', icon: Settings, group: 'nav', run: settingsPage },
    { name: '浏览器扩展 · 安装与连接', icon: Settings, group: 'nav', run: () => settings('extension') },
    { name: '应用版本与更新 · 稳定版 / Nightly', icon: Settings, group: 'action', run: p.openUpdates },
    { name: '功能探索 · 特性地图与分步引导', icon: BookOpen, group: 'nav', run: () => p.explore() },
    { name: p.night ? '日间模式' : '夜间模式', icon: p.night ? Sun : Moon, group: 'action', run: p.theme },
    { name: '紧急恢复', icon: LifeBuoy, group: 'action', run: p.rescue },
  ];
  const q = query.trim().toLowerCase();
  const apps = requestTargets(p.config);
  const rawResults = [
    ...links.filter((t) => t.name.toLowerCase().includes(q)),
    ...(q ? featureIds.filter(id => matchesFeature(id, q))
      .map(id => ({ name: '演示 · ' + features[id], icon: BookOpen, group: 'demo' as const, run: () => p.explore(id) })) : []),
    ...(local && q
      ? rows
          .filter((r) => matchRecord(r, q, now))
          .slice(0, 24)
          .map((r) => ({
            name:
              targetLabel(r.app) +
              ' · ' +
              decisionLabel(r, now) +
              ' · ' +
              r.source +
              ' · ' +
              new Date(r.createdAt).toLocaleString('zh-CN'),
            icon: Inbox,
            group: 'record' as const,
            run: () => showRequest('', r.key),
          }))
      : []),
    ...(local && q
      ? apps
          .filter((a) => (a + ' ' + targetLabel(a)).toLowerCase().includes(q))
          .slice(0, 8)
          .map((a) => ({
            name: '申请时间 · ' + targetLabel(a) + ' · ' + amount,
            icon: Plus,
            group: 'request' as const,
            run: () => showRequest(a),
          }))
      : []),
    ...(showPeers && q
      ? (peers?.active
          .filter((a) => a.name.toLowerCase().includes(q))
          .map((a) => ({ name: '管理助手 · ' + a.name, icon: Users, group: 'companion' as const, run: partner })) ?? [])
      : []),
  ];
  const { sections: groupedSections, flat: results } = groupFinderItems(rawResults);
  const current = Math.min(index, Math.max(0, results.length - 1));
  function open() {
    const el = dialog.current;
    if (!el) return;
    if (el.open) {
      el.querySelector('input')?.focus();
      return;
    }
    search('');
    select(0);
    setFinding(true);
    showDialog(el);
    el.querySelector('input')?.focus();
  }
  function run(i: number) {
    if (results[i]) {
      closeDialog(dialog.current);
      results[i].run();
    }
  }
  useEffect(() => {
    dialog.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [current, query]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (p.modal || e.isComposing ||
          document.querySelector('.zen-backdrop, .countdown-picker[open], .modal-backdrop, .drawer-backdrop')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const el = dialog.current;
        if (el?.open) {
          closeDialog(el);
          return;
        }
        if (document.querySelector('dialog[open]')) return;
        open();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [p.modal]);

  useEffect(() => tourLive.subscribe((effect) => {
    if (effect === 'orbit-palette') {
      search('专注');
      select(0);
      setFinding(true);
      showDialog(dialog.current, 'show');
    } else if (dialog.current?.open && !dialog.current.matches(':modal')) {
      closeDialog(dialog.current);
      setFinding(false);
      search('');
    }
  }), []);
  const sub = pending
    ? '审批中'
    : missing.length
      ? missing.length + ' 条待补充'
      : partial
        ? '部分批准 ' + latest.minutes + ' 分钟'
        : data
          ? '剩余 ' + data.remaining + ' 分钟'
          : '助手审批';
  return (
    <>
      <Orbit
        tone={tone}
        mood={mood}
        rounds={p.rounds} goalUnread={p.goalUnread}
        absorbPulse={p.absorbPulse}
        progress={p.progress}
        panel={page !== null}
        onBack={() => go(null)}
        active={page ? ['today', 'guardian', 'rules', 'review'].indexOf(page) : undefined}
        status={status}
        hint={local && !bad ? approvalMethod + ' · ' + amount : '点击状态查看详情'}
        actions={[
          ['今日专注', p.clock || p.tasks + ' 项待办', Clock, () => go('today'), p.goalUnread],
          [
            local || p.needsSetup ? '申请与记录' : '守护对话',
            local ? sub : p.pending ? p.pending + ' 待确认' : p.connected ? '已就绪' : '待配置',
            local || p.needsSetup ? Inbox : MessageSquare,
            () => {
              if (missing.length && page !== 'guardian' && !desk.selection.key && !desk.selection.app)
                choose('', missing[0].key);
              go('guardian');
            },
            Boolean(local ? (pending || missing.length || confirming) : p.pending),
          ],
          ['守护规则', awaiting ? awaiting + ' 条待确认' : p.config.appGroups.length + ' 个应用组', Compass, () => go('rules'), awaiting > 0],
          ['专注回顾', '用量统计 · 专注 ' + p.focus + ' 分钟', Activity, () => go('review')],
          ['紧急恢复', '应急申请与放行', LifeBuoy, p.rescue, p.emergency],
          [
            '偏好设置',
            pairing ? pairing + ' 个助手待确认' : local ? '守护者与助手' : '守护者与外观',
            Settings,
            pairing ? partner : settingsPage,
            pairing > 0,
          ],
        ]}
        details={
          <>
            <button className="btn btn-primary" data-tour="quota-open" onClick={p.openQuota}>查看应用额度</button>
            <div className="health-pop-row">
              审批方式 <strong>{local ? (data ? approvalMethod : '读取中') : p.connected ? '外部助手' : '待配置'}</strong>
            </div>
            <div className="health-pop-row">
              服务连接 <strong>{runtime.serverOnline ? '已连接' : '未连接'}</strong>
            </div>
            {local && (
              <>
                <div className="health-pop-row">
                  审批后台{' '}
                  <strong>
                    {!data || desk.failure ? '未知' : data.background ? '独立运行' : '随桌面运行'}
                  </strong>
                </div>
                <div className="health-pop-row">
                  用量证据{' '}
                  <strong>
                    {!data || desk.failure
                      ? '未知'
                      : !data.background
                        ? '随桌面采集'
                        : data.fresh
                          ? '已同步'
                          : '等待更新'}
                  </strong>
                </div>
                <div className="health-pop-row">
                  最近审批 <strong>{latest ? decisionLabel(latest, now) : '暂无记录'}</strong>
                </div>
              </>
            )}
            <div className="health-pop-row">
              窗口执行器{' '}
              <strong>{!runtime.isDesktop ? '浏览器模式' : runtime.watcherReady ? '就绪' : '未就绪'}</strong>
            </div>
            <button className="btn btn-sm health-pop-row" onClick={() => settings('extension')}>浏览器扩展 <strong>{runtime.extensionConnected ? '已连接' : '未连接'}</strong> ›</button>
            {!!awaiting && <button className="btn btn-primary btn-sm" onClick={() => go('rules')}>查看待确认规则</button>}
            {showPeers && (
              <button className="btn btn-sm" onClick={partner}>
                外部助手 ·{' '}
                {!peers
                  ? '未知'
                  : peers.enabled === false
                    ? '已关闭'
                    : !peers.localUrl
                      ? '端口异常'
                      : peers.active.length + ' 个已连接'}
              </button>
            )}
            <button className="btn btn-sm" onClick={settingsPage}>
              <ShieldCheck size={15} />
              守护者设置
            </button>
          </>
        }
      />
      <div className="orbit-tools">
        <button
          type="button"
          className="orbit-tool-icon"
          onClick={p.theme}
          aria-label={p.night ? '切换到日间模式' : '切换到夜间模式'}
          title={p.night ? '切换到暖纸日间模式' : '切换到低蓝光夜间模式'}
        >
          {p.night ? <Sun size={14} /> : <Moon size={14} />}
        </button>
        <button type="button" className="orbit-tool-search" onClick={open} aria-label="快速查找">
          <Search size={14} /> <span>Ctrl K</span>
        </button>
        {hasMinimizeAction() && (
          <button type="button" className="orbit-tool-icon" aria-label="最小化" title="最小化 · 悬停小球可控制计时" onClick={() => triggerMinimizeAction()}>
            <Minus size={15} />
          </button>
        )}
      </div>
      <dialog
        className="finder"
        data-tour="command-palette"
        ref={dialog}
        onClose={() => setFinding(false)}
        aria-label="快速查找"
        {...finderBackdrop}
      >
        <section>
          <div className="finder-search-bar">
            <Search size={16} className="finder-search-icon" aria-hidden="true" />
            <input
              aria-label="快速查找"
              role="combobox"
              aria-expanded="true"
              aria-controls="finder-results"
              aria-activedescendant={results.length ? 'result-' + current : undefined}
              placeholder={local ? '搜索应用、网站、助手或操作…' : '搜索页面或操作…'}
              value={query}
              onChange={(e) => {
                search(e.target.value);
                select(0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  run(current);
                }
                if (results.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                  e.preventDefault();
                  select((current + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="finder-clear-btn"
                aria-label="清空搜索"
                onClick={() => {
                  search('');
                  select(0);
                  dialog.current?.querySelector('input')?.focus();
                }}
              >
                <X size={14} />
              </button>
            )}
            <kbd className="finder-esc-kbd" aria-hidden="true">Esc</kbd>
          </div>
          <div id="finder-results" className="finder-results" role="listbox" aria-label="匹配结果">
            {groupedSections.map((section) => (
              <div key={section.id} className="finder-group">
                <div className="finder-group-title" aria-hidden="true">{section.label}</div>
                {section.items.map(({ name, icon: Icon, flatIndex }) => (
                  <button
                    key={flatIndex}
                    id={'result-' + flatIndex}
                    role="option"
                    tabIndex={-1}
                    aria-selected={flatIndex === current}
                    aria-current={flatIndex === current}
                    onMouseEnter={() => select(flatIndex)}
                    onClick={() => run(flatIndex)}
                  >
                    <span className="finder-item-icon" aria-hidden="true">
                      <Icon size={15} />
                    </span>
                    <span className="finder-item-label">{name}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
          {!results.length && (
            <div className="finder-empty">
              <p>没有匹配的操作或记录</p>
              <small>试试输入应用名、页面名称或「夜间模式」</small>
            </div>
          )}
          <footer>
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 打开</span>
            <span><kbd>Esc</kbd> 关闭</span>
          </footer>
        </section>
      </dialog>
    </>
  );
}
