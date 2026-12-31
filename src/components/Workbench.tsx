import { useLook, useLauncherLook } from './Appearance';
import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  BookOpen,
  CheckCircle2,
  Clock,
  Compass,
  Download,
  Gauge,
  Home,
  LifeBuoy,
  Loader2,
  Minus,
  Moon,
  Plus,
  Play,
  Pause,
  Search,
  Settings,
  Sun,
  Target,
  Users,
  Inbox,
  MessageSquare,
  ShieldCheck,
} from 'lucide-react';
import { devDesktopBridge, hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import { FOCUS_STYLES, hasProgress, timerVerb, TIMER_MODE_META, type FocusStyle, type Timer, type TimerAction } from '../engine/focusTimer';
import type { GoalState } from '../engine/goals';
import { searchGoals } from '../engine/goalSearch';
import type { LauncherMood, LauncherState } from '../engine/launcher';
import type { LauncherThought } from '../engine/thoughts';
import { Orbit } from './Orbit';
import { CommandPalette, type PaletteItem } from './CommandPalette';
import { closeDialog, showDialog } from './dialogLifecycle';
import type { NavTab, DesktopRuntimeStatus, PolicyConfig } from '../types';
import { decisionLabel, guardianWork, matchRecord, targetLabel, type Desk } from '../engine/guardianDesk';
import type { SettingsTab } from './SettingsDrawer';
import { features, featureIds, matchesFeature, type Feature } from '../engine/exploration';
import { tourLive } from '../engine/tourLive';
import { updateEntryLabel, updateEntryTitle, type UpdatesController } from './UpdateModal';

const EMPTY_GOAL_LATER: ReadonlySet<string> = new Set();

type Props = {
  update?: LauncherState['update'];
  updates: UpdatesController;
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
  goalState?: GoalState;
  goalLater?: ReadonlySet<string>;
  onLocateGoal?: (id: string) => void;
  onSearchGoals?: () => void;
  thoughts: LauncherThought[];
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
  const regionLook = useLook('orbit');
  const launcherLook = useLauncherLook();
  const [focusGoal, setFocusGoal] = useState(false);
  useEffect(() => {
    if (!focusGoal || page !== 'today') return;
    const composer = document.querySelector<HTMLElement>('[data-tour="goals-input"]');
    if (composer && !composer.getClientRects().length) {
      document.querySelector<HTMLButtonElement>('[data-show-focus][aria-pressed="false"]')?.click();
    }
    const frame = requestAnimationFrame(() => {
      setFocusGoal(false);
      if (document.querySelector('dialog[open]')) return;
      const field = document.querySelector<HTMLElement>(
        '[data-tour="goals-input"] [contenteditable="true"], [data-tour="goals-input"] textarea',
      );
      field?.focus({ preventScroll: true });
      field?.closest('form')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusGoal, page]);
  const [query, search] = useState('');
  const [index, select] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const now = Date.now();
  const rows = data?.history ?? [];
  const work = guardianWork(data, peers, desk.busy, now);
  const awaiting = work.awaiting;
  const confirming = work.confirming;
  const missing = work.missing;
  const pending = work.pending;
  const pairing = work.pairing.length;
  const amount = data
    ? data.unlimited
      ? '今日额外额度不限'
      : '额外可用 ' + data.remaining + ' / ' + data.daily + ' 分钟'
    : '正在读取额度';
  const partner = () => settings('companion');
  const settingsPage = () => settings('guardian');
  const showPeers = local && runtime.connectionMode === 'local';
  const bad =
    !runtime.signatureValid ||
    !runtime.serverOnline ||
    (runtime.isDesktop && !runtime.watcherReady);
  const status = !runtime.signatureValid
    ? '验签异常'
    : p.emergency
      ? '应急放行中'
      : !runtime.serverOnline
        ? '服务未连接'
        : runtime.isDesktop && !runtime.watcherReady
          ? '执行器未就绪'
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
              : data && !data.unlimited && data.remaining <= 5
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
  const remaining = !bad && data?.fresh && !data.unlimited ? data.remaining : null;
  const [finding, setFinding] = useState(false);
  useEffect(() => {
    const nextState = {
      tone, status, timer: p.timer, tasks: p.tasks, focus: p.focus, local, remaining,
      ...launcherLook, night: p.night, update: p.update, modal: p.modal || finding, rounds: p.rounds, goalUnread: p.goalUnread, mood,
      thoughts: p.thoughts,
    } as const;
    void window.vigilDesktop?.setOrbState?.(nextState);
    devDesktopBridge?.setOrbState(nextState);
  }, [launcherLook, tone, status, p.timer, p.tasks, p.focus, local, remaining, p.night, p.modal, finding, p.rounds, p.goalUnread, mood, p.update, p.thoughts]);
  useEffect(() => () => {
    void window.vigilDesktop?.setOrbState?.(null);
    devDesktopBridge?.setOrbState(null);
  }, []);
  const showRequest = (key = '') => {
    choose('', key);
    go('guardian');
  };
  const timerAutoPauseLabel = p.timer.autoPaused === 'device'
    ? '锁屏暂停 · 解锁后自动继续'
    : p.timer.autoPaused === 'offTarget'
      ? '等待回到允许的应用或网站'
      : '';
  const links: PaletteItem[] = !finding ? [] : [
    { id: 'page-home', group: 'pages', name: '返回悬浮球', icon: Home, shortcut: 'Esc', aliases: 'home orbit 首页 主页', switchesView: true, run: () => go(null) },
    { id: 'add-goal', group: 'actions', name: '新增目标', icon: Plus, aliases: '添加目标 新建目标 写下目标 新增待办 add goal task', switchesView: true,
      run: () => { go('today'); setFocusGoal(true); } },
    { id: 'search-goals', group: 'actions', name: '搜索目标', icon: Search, aliases: '查找目标 筛选目标 搜索待办 搜索备注 search goal find filter', switchesView: true,
      run: () => {
        if (p.onSearchGoals) p.onSearchGoals();
        else go('today');
      } },
    { id: 'page-today', group: 'pages', name: '今日专注', icon: Clock, shortcut: 'Alt+1', aliases: 'today focus timer pomodoro 番茄 目标', switchesView: true, run: () => go('today') },
    {
      id: 'act-timer',
      group: 'actions',
      name: timerAutoPauseLabel || (
        timerVerb(p.timer) + (p.timer.kind && p.timer.mode === 'focus' ? FOCUS_STYLES[p.timer.kind] : TIMER_MODE_META[p.timer.mode].label) + '计时'
      ),
      icon: p.timer.endsAt || p.timer.autoPaused ? Pause : Play,
      aliases: 'timer focus start pause pomodoro flow 计时 开始 暂停',
      switchesView: false,
      run: () => {
        if (p.timer.autoPaused) return;
        p.actOnTimer(p.timer.endsAt ? 'pause' : 'start');
      },
    },
    ...(!hasProgress(p.timer) ? (Object.keys(FOCUS_STYLES) as FocusStyle[]).map(kind => ({
      id: `act-style-${kind}`,
      group: 'actions' as const,
      name: '今日专注 · ' + FOCUS_STYLES[kind],
      icon: Clock,
      aliases: `timer focus ${kind} pomodoro flow deadline 专注`,
      switchesView: true,
      run: () => {
        if ((p.timer.kind ?? 'pomodoro') !== kind) p.actOnTimer(kind);
        go('today');
      },
    })) : []),
    { id: 'page-guardian', group: 'pages', name: local || p.needsSetup ? '申请记录' : '守护对话', icon: Inbox, shortcut: 'Alt+2', aliases: 'guardian request approval chat 审批 申请 申请与审批记录', switchesView: true, run: () => showRequest() },
    ...(showPeers ? [{ id: 'act-companion', group: 'assistants' as const, name: '外部助手 · 邀请与连接', icon: Users, aliases: 'mcp companion agent assistant pair 助手 配对 重新连接 重连 重新配对 升级客户端 旧版适配器维护', switchesView: true, run: partner }] : []),
    { id: 'page-rules', group: 'pages', name: '守护规则', icon: Compass, shortcut: 'Alt+3', aliases: 'rules curfew block domain app 规则 宵禁', switchesView: true, run: () => go('rules') },
    { id: 'page-review', group: 'pages', name: '专注回顾', icon: Activity, shortcut: 'Alt+4', aliases: 'review stats history usage 回顾 统计 用量', switchesView: true, run: () => go('review') },
    { id: 'act-settings', group: 'actions', name: '偏好设置', icon: Settings, aliases: 'settings preferences config 设置 偏好', switchesView: true, run: settingsPage },
    { id: 'act-extension', group: 'actions', name: '浏览器扩展 · 安装与连接', icon: Settings, aliases: 'extension chrome edge firefox browser 扩展 浏览器', switchesView: true, run: () => settings('extension') },
    {
      id: 'act-updates',
      group: 'actions',
      name:
        p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
          ? `应用更新 · 查看 v${p.updates.updateState.latestVersion} 更新内容`
          : p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
            ? `应用更新 · v${p.updates.updateState.latestVersion} 待安装`
            : '应用版本与更新 · 查看更新内容 / 稳定版 / Nightly',
      icon: ArrowUpCircle,
      aliases: 'update version nightly stable 更新 版本 降级 稳定版',
      switchesView: true,
      run: p.openUpdates,
    },
    ...(p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
      ? [{
          id: 'act-update-download',
          group: 'actions' as const,
          name: `立即下载更新 v${p.updates.updateState.latestVersion}`,
          icon: Download,
          aliases: 'update download 下载 更新',
          switchesView: true,
          run: () => {
            void p.updates.handleDownloadUpdate();
            p.openUpdates();
          },
        }]
      : []),
    ...(!p.updates.updateState.downgradeId && p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
      ? [{
          id: 'act-update-install',
          group: 'actions' as const,
          name: `立即安装更新 v${p.updates.updateState.latestVersion}`,
          icon: CheckCircle2,
          aliases: 'update install 安装 更新',
          switchesView: false,
          run: () => { void p.updates.handleInstallUpdate(); },
        }]
      : []),
    { id: 'act-explore', group: 'actions', name: '功能探索 · 特性地图与分步引导', icon: BookOpen, shortcut: 'F1', aliases: 'explore guide help tour 引导 帮助 探索', switchesView: true, run: () => p.explore() },
    { id: 'act-theme', group: 'actions', name: p.night ? '日间模式' : '夜间模式', icon: p.night ? Sun : Moon, aliases: p.night ? 'day light theme 浅色 亮色' : 'dark night theme 深色 暗色', switchesView: false, run: p.theme },
    { id: 'act-emergency', group: 'actions', name: '紧急恢复', icon: LifeBuoy, aliases: 'emergency rescue unlock 应急 紧急', switchesView: true, run: p.rescue },
  ];
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const goalMatches = finding && q && p.goalState
    ? searchGoals(p.goalState, p.goalLater ?? EMPTY_GOAL_LATER, q).allMatches.slice(0, 16)
    : [];
  const results: PaletteItem[] = !finding ? [] : [
    ...links.filter((t) => !q || words.every(word => (t.name + ' ' + (t.aliases ?? '')).toLowerCase().includes(word))),
    ...goalMatches.map((match) => {
      const detailParts: string[] = [];
      if (match.ancestors.length) detailParts.push(match.ancestors.join(' › '));
      if (match.snippet) {
        detailParts.push(match.snippetLabel ? `${match.snippetLabel}：${match.snippet}` : match.snippet);
      }
      return {
        id: `goal-${match.task.id}`,
        group: 'goals' as const,
        name: match.task.name,
        detail: detailParts.join(' · ') || undefined,
        badge: match.task.done && match.view !== 'archive' ? `${match.viewLabel} · 已完成` : match.viewLabel,
        icon: Target,
        switchesView: true,
        run: () => {
          if (p.onLocateGoal) p.onLocateGoal(match.task.id);
          else go('today');
        },
      };
    }),
    ...(q ? featureIds.filter(id => matchesFeature(id, q))
      .map(id => ({ id: `demo-${id}`, group: 'demos' as const, name: '演示 · ' + features[id], icon: BookOpen, switchesView: true, run: () => p.explore(id) })) : []),
    ...(local && q
      ? rows
          .filter((r) => matchRecord(r, q, now))
          .slice(0, 24)
          .map((r) => ({
            id: `rec-${r.key}`,
            group: 'records' as const,
            name:
              targetLabel(r.app) +
              ' · ' +
              decisionLabel(r, now) +
              ' · ' +
              r.source +
              ' · ' +
              new Date(r.createdAt).toLocaleString('zh-CN'),
            icon: Inbox,
            switchesView: true,
            run: () => showRequest(r.key),
          }))
      : []),
    ...(showPeers && q
      ? (peers?.active
          .filter((a) => a.name.toLowerCase().includes(q))
          .map((a) => ({ id: `peer-${a.id}`, group: 'assistants' as const, name: '管理助手 · ' + a.name, icon: Users, switchesView: true, run: partner })) ?? [])
      : []),
  ];
  function open() {
    const el = dialog.current;
    if (!el) return;
    if (el.open) {
      el.querySelector('input')?.focus();
      return;
    }
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    search('');
    select(0);
    setFinding(true);
    showDialog(el);
    el.querySelector('input')?.focus();
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      if (p.modal || e.isComposing ||
          document.querySelector('.zen-backdrop, .countdown-picker[open], .modal-backdrop, .drawer-backdrop')) return;
      e.preventDefault();
      const el = dialog.current;
      if (el?.open) {
        closeDialog(el);
        return;
      }
      if (!document.querySelector('dialog[open]')) open();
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
          ? (data.unlimited ? '额度不限' : '剩余 ' + data.remaining + ' 分钟')
          : '助手审批';
  const updateEntry = updateEntryLabel(p.updates.updateState);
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
          ['今日专注', p.clock || p.tasks + ' 项待办', Clock, () => go('today')],
          [
            local || p.needsSetup ? '申请记录' : '守护对话',
            local ? sub : p.pending ? p.pending + ' 待确认' : p.connected ? '已就绪' : '待配置',
            local || p.needsSetup ? Inbox : MessageSquare,
            () => showRequest(desk.selection.key),
          ],
          ['守护规则', awaiting ? awaiting + ' 条待确认' : p.config.appGroups.length + ' 个应用组', Compass, () => go('rules')],
          ['专注回顾', '用量统计 · 专注 ' + p.focus + ' 分钟', Activity, () => go('review')],
        ]}
        details={
          <>
            <button className="btn btn-primary" data-tour="quota-open" onClick={p.openQuota} data-tool="command">查看应用额度</button>
            <div className="health-pop-row">
              审批方式 <strong>{local ? (data ? approvalMethod : '读取中') : p.connected ? '外部助手' : '待配置'}</strong>
            </div>
            <div className="health-pop-row" data-health="server">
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
                <div className="health-pop-row" data-health="usage">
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
            <div className="health-pop-row" data-health="watcher">
              窗口执行器{' '}
              <strong>{!runtime.isDesktop ? '浏览器模式' : runtime.watcherReady ? '就绪' : '未就绪'}</strong>
            </div>
            <button className="btn btn-sm health-pop-row" onClick={() => settings('extension')} data-tool="command">浏览器扩展 <strong>{runtime.extensionConnected ? '已连接' : '未连接'}</strong> ›</button>
            {!!awaiting && <button className="btn btn-primary btn-sm" onClick={() => go('rules')} data-tool="command">查看待确认规则</button>}
            {showPeers && (
              <button className="btn btn-sm" onClick={partner} data-tool="command">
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
            <button className="btn btn-sm health-pop-row" data-tour="health-updates-btn" onClick={p.openUpdates} data-tool="command">
              应用版本与更新{' '}
              <strong>
                {p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
                  ? `待安装 v${p.updates.updateState.latestVersion}`
                  : p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
                    ? `${p.updates.updateState.downgradeId ? '较旧稳定版' : '新版本'} v${p.updates.updateState.latestVersion}`
                    : p.updates.updateState.phase === 'downloading'
                      ? `下载中 ${p.updates.updateState.percent ?? 0}%`
                      : `v${p.updates.updateState.currentVersion}`}
              </strong>{' '}
              ›
            </button>
            <button className="btn btn-sm" onClick={settingsPage} data-tool="command">
              <ShieldCheck size={15} />
              助手设置
            </button>
          </>
        }
      />
      <div {...regionLook} className="orbit-tools">
        {updateEntry && (
          <button
            type="button"
            className="orbit-update-btn"
            data-tour="orbit-update-btn"
            data-phase={p.updates.updateState.phase}
            onClick={p.openUpdates}
            aria-label="查看应用更新"
            title={updateEntryTitle(p.updates.updateState)} data-tool="state"
          >
            {p.updates.updateState.phase === 'ready' ? (
              <CheckCircle2 size={15} />
            ) : p.updates.updateState.phase === 'downloading' ? (
              <Download size={15} />
            ) : p.updates.updateState.phase === 'verifying' || p.updates.updateState.phase === 'installing' ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <ArrowUpCircle size={15} />
            )}
            <span className="orbit-update-label">{updateEntry}</span>
          </button>
        )}
        <button
          type="button"
          className="orbit-tool-icon"
          data-tour="orbit-quota-btn"
          onClick={p.openQuota}
          aria-label="查看应用额度"
          title="查看应用额度" data-tool="command"
        >
          <Gauge size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="orbit-tool-icon"
          data-tour="orbit-theme-btn"
          onClick={p.theme}
          aria-label={p.night ? '切换为日间模式' : '切换为夜间模式'}
          title={p.night ? '切换为日间模式' : '切换为夜间模式'} data-tool="state"
        >
          {p.night ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="orbit-tool-icon"
          data-tour="orbit-emergency-btn"
          data-action="emergency"
          onClick={p.rescue}
          aria-label="紧急"
          title="紧急" data-tool="command"
        >
          <LifeBuoy size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="orbit-tool-icon"
          data-tour="orbit-settings-btn"
          onClick={pairing ? partner : settingsPage}
          aria-label="设置"
          title="设置" data-tool="command"
        >
          <Settings size={18} aria-hidden="true" />
        </button>
        <button className="orbit-tool-search" onClick={open} aria-label="快速查找" title="快速查找 · Ctrl+K" data-tool="command">
          <Search size={14} /> <span>Ctrl K</span>
        </button>
        {hasMinimizeAction() && (
          <button className="orbit-tool-icon" aria-label="最小化" data-theme-navigate="" title="最小化 · 悬停小球可控制计时" onClick={() => triggerMinimizeAction()} data-tool="command">
            <Minus size={15} />
          </button>
        )}
      </div>
      <CommandPalette
        dialogRef={dialog}
        openerRef={openerRef}
        query={query}
        onQueryChange={search}
        index={index}
        onIndexChange={select}
        items={results}
        local={local}
        onCloseState={() => setFinding(false)}
      />
    </>
  );
}
