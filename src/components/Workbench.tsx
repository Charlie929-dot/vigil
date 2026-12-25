import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  BookOpen,
  CheckCircle2,
  Clock,
  Compass,
  Download,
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
  Users,
  Inbox,
  MessageSquare,
  ShieldCheck,
} from 'lucide-react';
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
import { isUpdateActionable, type UpdatesController } from './UpdateModal';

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
  const timerAutoPauseLabel = p.timer.autoPaused === 'device'
    ? '锁屏暂停 · 解锁后自动继续'
    : p.timer.autoPaused === 'offTarget'
      ? '等待回到预期应用或网站'
      : '';
  const links = [
    { name: '返回悬浮球', icon: Home, run: () => go(null) },
    { name: '今日专注', icon: Clock, run: () => go('today') },
    {
      name: timerAutoPauseLabel || (
        timerVerb(p.timer) + (p.timer.kind && p.timer.mode === 'focus' ? FOCUS_STYLES[p.timer.kind] : TIMER_MODE_META[p.timer.mode].label) + '计时'
      ),
      icon: p.timer.endsAt || p.timer.autoPaused ? Pause : Play,
      run: () => {
        if (p.timer.autoPaused) return;
        p.actOnTimer(p.timer.endsAt ? 'pause' : 'start');
      },
    },
    ...(!hasProgress(p.timer) ? (Object.keys(FOCUS_STYLES) as FocusStyle[]).map(kind => ({
      name: '今日专注 · ' + FOCUS_STYLES[kind], icon: Clock,
      run: () => {
        if ((p.timer.kind ?? 'pomodoro') !== kind) p.actOnTimer(kind);
        go('today');
      },
    })) : []),
    { name: local || p.needsSetup ? '申请与审批记录' : '守护对话', icon: Inbox, run: () => go('guardian') },
    ...(local ? [{ name: '新申请', icon: Plus, run: () => showRequest() }] : []),
    ...(showPeers ? [{ name: '外部助手 · 邀请与连接', icon: Users, run: partner }] : []),
    { name: '守护规则', icon: Compass, run: () => go('rules') },
    { name: '专注回顾', icon: Activity, run: () => go('review') },
    { name: '偏好设置', icon: Settings, run: settingsPage },
    { name: '浏览器扩展 · 安装与连接', icon: Settings, run: () => settings('extension') },
    {
      name:
        p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
          ? `应用更新 · 查看 v${p.updates.updateState.latestVersion} 更新内容`
          : p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
            ? `应用更新 · v${p.updates.updateState.latestVersion} 待安装`
            : '应用版本与更新 · 查看更新内容 / 稳定版 / Nightly',
      icon: ArrowUpCircle,
      run: p.openUpdates,
    },
    ...(p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
      ? [{
          name: `立即下载更新 v${p.updates.updateState.latestVersion}`,
          icon: Download,
          run: () => {
            void p.updates.handleDownloadUpdate();
            p.openUpdates();
          },
        }]
      : []),
    ...(p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
      ? [{
          name: `立即安装更新 v${p.updates.updateState.latestVersion}`,
          icon: CheckCircle2,
          run: () => { void p.updates.handleInstallUpdate(); },
        }]
      : []),
    { name: '功能探索 · 特性地图与分步引导', icon: BookOpen, run: () => p.explore() },
    { name: p.night ? '日间模式' : '夜间模式', icon: p.night ? Sun : Moon, run: p.theme },
    { name: '紧急恢复', icon: LifeBuoy, run: p.rescue },
  ];
  const q = query.trim().toLowerCase();
  const apps = requestTargets(p.config);
  const results = [
    ...links.filter((t) => t.name.toLowerCase().includes(q)),
    ...(q ? featureIds.filter(id => matchesFeature(id, q))
      .map(id => ({ name: '演示 · ' + features[id], icon: BookOpen, run: () => p.explore(id) })) : []),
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
            run: () => showRequest(a),
          }))
      : []),
    ...(showPeers && q
      ? (peers?.active
          .filter((a) => a.name.toLowerCase().includes(q))
          .map((a) => ({ name: '管理助手 · ' + a.name, icon: Users, run: partner })) ?? [])
      : []),
  ];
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
          ['今日专注', p.clock || p.tasks + ' 项待办', Clock, () => go('today')],
          [
            local || p.needsSetup ? '申请与记录' : '守护对话',
            local ? sub : p.pending ? p.pending + ' 待确认' : p.connected ? '已就绪' : '待配置',
            local || p.needsSetup ? Inbox : MessageSquare,
            () => {
              if (missing.length && page !== 'guardian' && !desk.selection.key && !desk.selection.app)
                choose('', missing[0].key);
              go('guardian');
            },
          ],
          ['守护规则', awaiting ? awaiting + ' 条待确认' : p.config.appGroups.length + ' 个应用组', Compass, () => go('rules')],
          ['专注回顾', '用量统计 · 专注 ' + p.focus + ' 分钟', Activity, () => go('review')],
          ['紧急恢复', '应急申请与放行', LifeBuoy, p.rescue],
          [
            '偏好设置',
            pairing ? pairing + ' 个助手待确认' : local ? '守护者与助手' : '守护者与外观',
            Settings,
            pairing ? partner : settingsPage,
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
            <button className="btn btn-sm health-pop-row" data-tour="health-updates-btn" onClick={p.openUpdates}>
              应用版本与更新{' '}
              <strong>
                {p.updates.updateState.phase === 'ready' && p.updates.updateState.latestVersion
                  ? `待安装 v${p.updates.updateState.latestVersion}`
                  : p.updates.updateState.phase === 'available' && p.updates.updateState.latestVersion
                    ? `新版本 v${p.updates.updateState.latestVersion}`
                    : p.updates.updateState.phase === 'downloading'
                      ? `下载中 ${p.updates.updateState.percent ?? 0}%`
                      : `v${p.updates.updateState.currentVersion}`}
              </strong>{' '}
              ›
            </button>
            <button className="btn btn-sm" onClick={settingsPage}>
              <ShieldCheck size={15} />
              守护者设置
            </button>
          </>
        }
      />
      <div className="orbit-tools">
        {isUpdateActionable(p.updates.updateState.phase) && (
          <button
            className="orbit-update-btn"
            data-tour="orbit-update-btn"
            onClick={p.openUpdates}
            aria-label="查看应用更新"
            title="无需进入设置，点击查看更新内容、下载或安装"
          >
            {p.updates.updateState.phase === 'ready' ? (
              <CheckCircle2 size={14} />
            ) : p.updates.updateState.phase === 'downloading' ? (
              <Download size={14} />
            ) : p.updates.updateState.phase === 'verifying' || p.updates.updateState.phase === 'installing' ? (
              <Loader2 size={14} className="spin" />
            ) : (
              <ArrowUpCircle size={14} />
            )}
            <span>
              {p.updates.updateState.phase === 'ready'
                ? '待安装'
                : p.updates.updateState.phase === 'downloading'
                  ? `下载 ${p.updates.updateState.percent ?? 0}%`
                  : p.updates.updateState.phase === 'verifying'
                    ? '校验中'
                    : p.updates.updateState.phase === 'installing'
                      ? '安装中'
                      : p.updates.updateState.latestVersion
                        ? `更新 v${p.updates.updateState.latestVersion}`
                        : '有更新'}
            </span>
          </button>
        )}
        <button onClick={open} aria-label="快速查找">
          <Search size={14} /> Ctrl K
        </button>
        {hasMinimizeAction() && (
          <button aria-label="最小化" title="最小化 · 悬停小球可控制计时" onClick={() => triggerMinimizeAction()}>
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
          <div id="finder-results" role="listbox" aria-label="匹配结果">
            {results.map(({ name, icon: Icon }, i) => (
              <button key={i} id={'result-' + i} role="option" tabIndex={-1}
                aria-selected={i === current} aria-current={i === current} onClick={() => run(i)}>
                <Icon size={16} />
                {name}
              </button>
            ))}
          </div>
          {!results.length && <p>没有匹配的操作或记录</p>}
          <footer>↑ ↓ 选择　 Enter 打开　 Esc 关闭</footer>
        </section>
      </dialog>
    </>
  );
}
