import { useEffect, useRef, useState } from 'react';
import { History, Plus, X } from 'lucide-react';
import { companionSummary } from '../engine/companionView';
import { unreadGoals, activeTasks, migrateGoals, updateGoals, type GoalAction, type GoalState } from '../engine/goals';
import { pairingGoals, pairingPermissions, goalPermissionChange, previewUpgradePrompt } from '../engine/companionView';
import { copyBrowserText } from '../engine/tourFrame';
import type { CompanionStatus, EmergencyState, FocusTask, GoalExpectationCredential } from '../types';
import { previewCreation } from '../../server/assistant-dispatch.mjs';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import { discover } from '../../server/assistant-discovery.mjs';
import { readGoalPage } from '../engine/assistantQuery';
import { applyGoalBatch } from '../engine/assistantMutations';
import { describeGoalAllowance } from '../engine/goalExpectationAllowances';
import { updateSimulatedGoalCredential } from '../engine/devSimCredentials';
import { CompanionPanel } from './CompanionPanel';
import { EmergencyModal } from './EmergencyModal';
import { GoalChanges, type GoalPanel } from './GoalChanges';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';

// Only the delivery boundary is simulated. Use the same reducer, permissions UI,
// change list and rollback controls as the desktop client, entirely in memory.
const DEMO_CODE = '628413';

function delivery(state: GoalState, goalId?: string): GoalAction {
  const seq = (state.received.preview ?? 0) + 1;
  const count = state.goals.length;
  return { type: 'receive', batch: { stream: 'preview', events: [{
    baseRevision: state.goals.find(g => g.id === goalId)?.revision,
    action: goalId ? 'rename_goal' : 'add_goal',
    goalId: goalId ?? 'sample-' + seq, peerId: 'demo', actor: '示例助手',
    at: Date.now(), seq,
    name: goalId ? `复习 ${10 + seq * 10} 个单词` : count ? `复习第 ${count + 1} 组单词` : '复习 50 个单词',
  }] } };
}

function createExample() {
  const state = migrateGoals([], Date.now());
  updateGoals(state, delivery(state), Date.now());
  updateGoals(state, delivery(state, state.goals[0].id), Date.now());
  return state;
}

type DemoPeer = CompanionStatus['active'][number];
type DemoPending = CompanionStatus['pending'][number];
type DemoPresence = 'online' | 'offline_5m' | 'never_seen';
type DemoEmergencyStage = 'sent' | 'machine_ack' | 'received';

function buildDemoEmergency(stage: DemoEmergencyStage, now = Date.now()): EmergencyState {
  const base: EmergencyState = {
    phase: 'waiting',
    requestId: 'EMG-DEMO',
    target: '*',
    startedAt: now - 10_000,
    waitEndsAt: 0,
    releaseEndsAt: 0,
    reason: '本地演示：紧急查资料',
  };
  if (stage === 'machine_ack') {
    return {
      ...base,
      machineAcks: [
        {
          peerId: 'demo',
          peerName: '示例助手',
          requestId: 'EMG-DEMO',
          // Intentionally differs from client startedAt to demonstrate requestId-only matching.
          startedAt: now - 7_000,
          ackedAt: now - 6_000,
        },
      ],
    };
  }
  if (stage === 'received') {
    return {
      ...base,
      receivedAt: now,
      waitEndsAt: now + 60_000,
    };
  }
  return base;
}

function demoLastSeen(mode: DemoPresence, now = Date.now()): number | undefined {
  if (mode === 'online') return now;
  if (mode === 'offline_5m') return now - 5 * 60_000;
  return undefined;
}

function createManager(getPresence: () => DemoPresence) {
  let peers: DemoPeer[] = [{ id: 'demo', name: '示例助手', attachments: false, ...pairingGoals(false, 'all'), rules: false, emergency: false }];
  let pending: DemoPending[] = [];
  let joinUntil = 0;
  let inviteUntil = 0;
  let verified = false;
  let prompt: string | undefined;
  const relay: NonNullable<CompanionStatus['relay']> = {
    phase: 'off', demo: true, address: 'relay.example',
    expiry: Date.now() + 10 * 86400000, fingerprint: '示例助手指纹', hostFingerprint: '示例主机指纹',
  };
  const prune = (now: number) => {
    pending = pending.filter((item) => item.expires > now);
    if (joinUntil && joinUntil <= now) {
      joinUntil = 0;
      pending = pending.filter((item) => !item.reverse);
    }
    if (inviteUntil && inviteUntil <= now) inviteUntil = 0;
  };
  return async (input: unknown): Promise<CompanionStatus> => {
    const { action, id, name, transport } = input as { action?: string; id?: string; name?: string; transport?: string };
    const act = action || 'list';
    const now = Date.now();
    prune(now);
    prompt = undefined;
    switch (act) {
      case 'list':
        break;
      case 'enable_emergency':
      case 'disable_emergency':
      case 'enable_attachments':
      case 'disable_attachments':
      case 'enable_all_goals':
      case 'disable_goals':
      case 'enable_auto_rules':
      case 'enable_rules':
      case 'disable_rules': {
        const peer = peers.find((item) => item.id === id);
        if (!peer) throw new Error('演示助手不存在或已移除。');
        const change = goalPermissionChange(act);
        if (change) Object.assign(peer, change);
        else if (act.endsWith('_attachments')) peer.attachments = peer.goalScope === 'all' && act === 'enable_attachments';
        else if (act.endsWith('_rules')) {
          peer.ruleScope = act === 'enable_auto_rules' ? 'auto' : act === 'enable_rules' ? 'collab' : 'off';
          peer.rules = peer.ruleScope !== 'off';
        }
        else peer.emergency = act === 'enable_emergency';
        break;
      }
      case 'relay_refresh':
        if (relay.phase === 'retry') relay.phase = 'online';
        break;
      case 'relay_start': relay.phase = 'online'; break;
      case 'relay_stop': relay.phase = 'off'; break;
      case 'relay_demo':
        relay.phase = relay.phase === 'online' ? 'retry' : 'online';
        relay.attempts = 1;
        break;
      case 'verify_local':
        verified = !verified;
        if (!verified) throw new Error('模拟端口不可达，请检查服务后重试。');
        break;
      case 'verify': break;
      case 'invite': {
        const peerName = (name || '学习助手').trim().slice(0, 48) || '学习助手';
        const expires = now + 180000;
        inviteUntil = expires;
        pending = [
          ...pending.filter((item) => item.reverse),
          { id: `demo-invite-${now}`, name: peerName, code: DEMO_CODE, expires, status: 'pending' },
        ];
        prompt = transport === 'mcp'
          ? `模拟 MCP 配置（仅开发演示，不会连接真实助手）：请在助手中核对 6 位数字 ${DEMO_CODE} 后在本机确认。`
          : `模拟连接提示词（仅开发演示，不会连接真实助手）：请向本机助手展示 6 位数字 ${DEMO_CODE} 后点确认。`;
        break;
      }
      case 'open_join':
        joinUntil = now + 180000;
        pending = [
          ...pending.filter((item) => !item.reverse),
          { id: `demo-reverse-${now}`, reverse: true, status: 'pending', name: '远端示例助手', code: '903417', expires: joinUntil },
        ];
        break;
      case 'close_join':
        joinUntil = 0;
        pending = pending.filter((item) => !item.reverse);
        break;
      case 'approve': {
        const item = pending.find((candidate) => candidate.id === id);
        if (!item) throw new Error('该连接请求已失效。');
        pending = pending.filter((candidate) => candidate.id !== id);
        peers = [
          ...peers,
          {
            id: item.id,
            name: item.name,
            ...pairingPermissions(item.reverse, input),
          },
        ];
        if (!item.reverse) inviteUntil = 0;
        break;
      }
      case 'upgrade_prompt': {
        const peer = peers.find((candidate) => candidate.id === id);
        prompt = previewUpgradePrompt(peer);
        break;
      }
      case 'reject': {
        const item = pending.find((candidate) => candidate.id === id);
        pending = pending.filter((candidate) => candidate.id !== id);
        if (item && !item.reverse && !pending.some((candidate) => !candidate.reverse)) inviteUntil = 0;
        break;
      }
      case 'revoke':
        peers = peers.filter((item) => item.id !== id);
        break;
      default:
        throw new Error('演示不会生成真实凭证。真实连接请在桌面端操作。');
    }
    return {
      enabled: true,
      localUrl: 'http://127.0.0.1:47829',
      relay: { ...relay },
      active: peers.map((peer) => ({
        ...peer,
        lastSeen: demoLastSeen(getPresence(), now),
        reportedRoute: verified ? 'serve' as const : 'loopback' as const,
      })),
      pending: [...pending],
      ...(prompt ? { prompt } : {}),
      ...(inviteUntil > now ? { expires: inviteUntil } : {}),
      ...(joinUntil > now ? { joinUntil } : {}),
    };
  };
}

function demoExpectation(task: FocusTask) {
  const parts = [
    ...(task.expectedApps ?? []),
    ...(task.expectedDomains ?? []),
  ];
  return parts.length ? `预期：${parts.join(' · ')}` : '';
}

function expectationAction(state: GoalState, task: FocusTask, clear: boolean): GoalAction {
  const seq = (state.received.preview ?? 0) + 1;
  return { type: 'receive', batch: { stream: 'preview', events: [{
    action: 'set_goal_expectation', goalId: task.id, peerId: 'demo', actor: '示例助手',
    at: Date.now(), seq, name: '',
    baseRevision: state.goals.find(g => g.id === task.id)?.revision,
    ...(clear ? {} : { expectedApps: ['code'], expectedDomains: ['mooc.example'] }),
  }] } };
}

function sampleManualGoal() {
  const state = migrateGoals([], Date.now());
  const now = Date.now();
  updateGoals(state, { type: 'add', id: 'english', name: '英语学习' }, now);
  updateGoals(state, { type: 'tree', op: 'edit', ids: ['english'], patch: { note: '先听第 3 段，再核对原文' } }, now);
  updateGoals(state, { type: 'tree', op: 'note', note: '听力第 3 段需要重听' }, now);
  updateGoals(state, { type: 'tree', op: 'round', name: '英语学习', seconds: 1500,
    ids: ['english'], credits: new Map([['english', 1500]]) }, now);
  return state;
}

function AssistantToolsDemo({ peer }: { peer?: DemoPeer }) {
  const [online, setOnline] = useState(true);
  const [state, setState] = useState(sampleManualGoal);
  const [result, setResult] = useState('');
  const access = { peerId: peer?.id ?? '', scope: peer?.goalScope ?? 'off' };
  const info = discover({ paired: !!peer, scope: access.scope, rules: peer?.rules, ruleScope: peer?.ruleScope,
    attachments: peer?.attachments, emergency: peer?.emergency, desktop: online, accessRevision: `${access.scope}:${peer?.ruleScope ?? ''}` });
  const [draft, setDraft] = useState(false);
  const [saved, setSaved] = useState(false);
  const canRead = online && info.tools.some(t => t.name === 'vigil_attachment_read');
  const enabled = online && info.tools.some(t => t.name === 'vigil_list_goals');
  const tasks = activeTasks(state);
  const split = tasks.length > 1;
  const [corrected, setCorrected] = useState(false);
  function previewDay() {
    const check = previewCreation([
      {name:'数电', plannedDay:corrected?'2026-12-29':'2026-12-30', start:'2026-12-29T09:00', end:'2026-12-29T10:00'},
      {name:'复习', children:[corrected?{name:'整理错题'}:{}]},
    ], {cleanExpectedApps,cleanExpectedDomains});
    setResult(check.valid ? '两项参数均通过。仅预检，未创建目标。' :
      check.errors.map(e => e.field + ' ' + e.expected).join('。'));
    setCorrected(!corrected);
  }
  function run(action: 'trial' | 'split' | 'conflict' | 'history') {
    if (!enabled) return;
    try {
      if (action === 'history') {
        const row = readGoalPage(state, { action: 'vigil_focus_history', goalId: 'english' }, access).items[0];
        setResult(`英语学习 · ${Number(row.seconds) / 60} 分钟 · ${row.note}`);
        return;
      }
      const next = structuredClone(state);
      const revision = next.goals[0].revision ?? next.goals[0].versions.length;
      if (action === 'trial') {
        const trial = applyGoalBatch(next, { action: 'vigil_update_goal', goalId: 'english',
          patch: { note: '先复习听力' }, baseRevision: revision, dryRun: true,
          peerId: access.peerId, id: 'trial-' + revision, fingerprint: 'trial' }, Date.now());
        if (!('validated' in trial)) throw Error('未收到试运行回执');
        setResult(`桌面试运行通过（${trial.validated} 项）。备注未修改，正式提交需换新请求编号并去掉 dryRun。`);
        return;
      }
      if (action === 'conflict') {
        updateGoals(next, { type: 'tree', op: 'edit', ids: ['english'], patch: { note: '我刚更新了计划' } }, Date.now());
        setState(structuredClone(next));
      }
      const cmd = action === 'split'
        ? { action: 'vigil_create_goal', name: '听力', parentId: 'english', baseRevision: revision }
        : { action: 'vigil_update_goal', goalId: 'english', patch: { note: '助手的新计划' }, baseRevision: revision };
      applyGoalBatch(next, { ...cmd, peerId: access.peerId, id: 'demo-' + revision,
        fingerprint: JSON.stringify(cmd) }, Date.now());
      setState(next);
      setResult('已同步，原目标已更新。');
    } catch (err) {
      setResult(action === 'conflict' ? '版本冲突，保留你刚写下的备注。请让助手重新读取目标。' : String(err));
    }
  }
  return <section className="goal-entry">
    <div className="goal-heading">
      <strong>工具发现 · {peer?.name ?? '未配对'}</strong>
      <button className="btn btn-sm" onClick={() => { setOnline(!online); setResult(''); }}>
        {online ? '模拟桌面离线' : '恢复在线'}
      </button>
    </div>
    <p className="companion-note" role="status">
      {info.tools.length} 个已发现工具 · {!online ? '桌面离线，恢复在线后可继续试运行和复盘。' : enabled
        ? '全部目标 · 可整理手写目标并复盘。' : '在「连接与权限」选择「全部目标」后可整理手写目标并复盘。'}
    </p>
    {enabled && <details>
      <summary>查看本次调用随附的今日目标与备注</summary>
      {readGoalPage(state, {action:'vigil_list_goals'}, access).items.map(item =>
        <p key={String(item.goalId)}>{String(item.name)} · {String(item.note || '暂无备注')}</p>)}
    </details>}
    <details><summary>查看工具与更新说明</summary>
      <p className="companion-note">{info.changes.join(' ')}</p>
      <p className="companion-note" style={{ overflowWrap: 'anywhere' }}>{info.tools.map(t => t.name).join(' · ')}</p>
    </details>
    <p>目标资料 · {canRead ? '模拟库内副本' : '桌面在线且开启「全部目标」和「目标资料」后可读写。'}</p>
    <div className="goal-buttons">
      <button className="btn btn-sm" disabled={!canRead} onClick={() => setResult(saved ? '复习.txt · 第 2 版 · 听力练习' : '复习.txt · 第 1 版 · 词汇练习')}>读取示例资料</button>
      <button className="btn btn-sm" disabled={!canRead || draft || saved} onClick={() => { setDraft(true); setResult('已上传「听力练习」，尚未提交。'); }}>上传分片</button>
      <button className="btn btn-sm" disabled={!canRead || !draft} onClick={() => { setDraft(false); setSaved(true); setResult('已保存第 2 版，原件未改动。'); }}>提交副本</button>
    </div>
    <p>手写目标 · {tasks.map(t => t.name).join(' → ')} {tasks[0].note}</p>
    <div className="goal-buttons">
      <button className="btn btn-sm" disabled={!enabled} onClick={previewDay}>{corrected?'修正并重新预检':'预检整天计划'}</button>
      <button className="btn btn-sm" disabled={!enabled} onClick={() => run('trial')}>试运行单项修改</button>
      <button className="btn btn-sm" disabled={!enabled || split} onClick={() => run('split')}>添加听力步骤</button>
      <button className="btn btn-sm" disabled={!enabled} onClick={() => run('history')}>专注复盘</button>
      <button className="btn btn-sm" disabled={!enabled} onClick={() => run('conflict')}>模拟同时编辑</button>
    </div>
    <span role="status" className="companion-note">{result}</span>
  </section>;
}

export function DevAssistantPreview({ close }: { close: () => void }) {
  const [presenceMode, setPresenceMode] = useState<DemoPresence>('online');
  const presenceRef = useRef<DemoPresence>('online');
  presenceRef.current = presenceMode;
  const [manage] = useState(() => createManager(() => presenceRef.current));
  const [demoEmergency, setDemoEmergency] = useState<EmergencyState>();
  const [tab, setTab] = useState<'companion' | 'goals'>('companion');
  const [peer, setPeer] = useState<DemoPeer>();
  const writable = !!peer?.goals;
  const [state, setState] = useState(createExample);
  const [credentials, setCredentials] = useState<GoalExpectationCredential[]>([]);
  const [panel, show] = useState<GoalPanel>();
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useDialogBackdrop(close);
  const ignoreClose = useRef(false);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    showDialog(el);
    return () => {
      if (el.open) {
        ignoreClose.current = true;
        closeDialog(el);
      }
    };
  }, []);
  const tasks = activeTasks(state);
  const unread = new Set(unreadGoals(state).map(g => g.id));
  function applyDemoExpectation(task: FocusTask, clear: boolean) {
    void dispatch(expectationAction(state, task, clear)).then((ok) => {
      if (!ok) return;
      setCredentials(prev => updateSimulatedGoalCredential(
        prev,
        task.id,
        clear ? [] : ['code'],
        clear ? [] : ['mooc.example'],
      ));
    });
  }
  async function dispatch(action: GoalAction | 'reset') {
    try {
      const next = structuredClone(state);
      if (action === 'reset') return false;
      updateGoals(next, action, Date.now());
      setState(next);
      setError('');
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  }
  const copy = copyBrowserText;
  return <dialog ref={dialog} className="goal-dialog dev-assistant" aria-labelledby="preview-title"
    {...backdrop} onKeyDown={e => e.stopPropagation()} onCancel={e => {
      if (demoEmergency) {
        e.preventDefault();
        setDemoEmergency(undefined);
      }
    }} onClose={e => {
      if (ignoreClose.current) {
        ignoreClose.current = false;
        return;
      }
      if (e.target === e.currentTarget) close();
    }}>
    <header className="goal-heading dev-assistant-head">
      <div>
        <h2 id="preview-title">外部助手 · 开发演示</h2>
        <p className="companion-note">示例数据只在这个对话框里生效，不会连接真实助手，也不影响你的目标和探索进度。</p>
      </div>
      <button aria-label="关闭演示" className="icon-btn" onClick={() => closeDialog(dialog.current)}><X size={16} /></button>
    </header>

    <div className="companion-subtabs dev-assistant-tabs" role="tablist" aria-label="演示内容">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'companion'}
        className={`pill-choice sm ${tab === 'companion' ? 'active' : ''}`}
        onClick={() => setTab('companion')}
      >
        连接与权限
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'goals'}
        className={`pill-choice sm ${tab === 'goals' ? 'active' : ''}`}
        onClick={() => setTab('goals')}
      >
        目标同步
      </button>
    </div>

    <div className="dev-assistant-pane" hidden={tab !== 'companion'}>
      <section className="emg-demo-box" aria-label="心跳与应急投递模拟" style={{ marginBottom: 12 }}>
        <div className="emg-demo-head">
          <span>本地模拟 · 心跳与应急三阶段</span>
          <small>仅内存预览，不发送真实消息</small>
        </div>
        <div className="emg-demo-actions" style={{ marginBottom: 6 }}>
          {([
            ['online', '在线'],
            ['offline_5m', '心跳中断 5 分钟'],
            ['never_seen', '已配对尚无通信'],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`pill-choice sm ${presenceMode === mode ? 'active' : ''}`}
              aria-pressed={presenceMode === mode}
              onClick={() => setPresenceMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>
        <p style={{ marginBottom: 8 }}>
          {companionSummary({
            enabled: true,
            status: {
              enabled: true,
              localUrl: 'http://127.0.0.1:47829',
              active: [{ id: 'demo', name: '示例助手', lastSeen: demoLastSeen(presenceMode) }],
              pending: [],
            },
          }).detail}
        </p>
        <div className="emg-demo-actions">
          <button type="button" className="btn btn-sm" onClick={() => setDemoEmergency(buildDemoEmergency('sent'))}>
            等待送达助手机器
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setDemoEmergency(buildDemoEmergency('machine_ack'))}>
            助手机器已收到（未计时）
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setDemoEmergency(buildDemoEmergency('received'))}>
            助手已收到（60 秒审批中）
          </button>
        </div>
      </section>
      <CompanionPanel
        simulated
        standalone
        paused={tab !== 'companion'}
        manage={manage}
        copy={copy}
        onStatusChange={status => setPeer(status.active.find(p => p.goalScope === 'all')
          ?? status.active.find(p => p.goals) ?? status.active[0])}
      />
      <p className="companion-note dev-assistant-foot">
        演示支持：复制提示词生成模拟邀请（核对码 {DEMO_CODE}）、确认或拒绝、主动申请、复制重连提示词、重新配对（确认后替换旧凭证）、权限开关、移除，以及诊断与中继的模拟开关。
      </p>
      <section className="companion-panel-card" aria-label="模拟 vigil_status 总览与错误回执">
        <div className="companion-card-head">
          <strong>vigil_status 总览与错误回执 · 模拟</strong>
          <span className="chip">模拟数据</span>
        </div>
        <p className="companion-note">
          展示外部助手调用 <code>vigil_status</code>（按当前权限裁剪）与 409 版本冲突结构化回执的样例，不连接真实服务。
        </p>
        <pre className="companion-break" style={{ fontSize: 11.5, margin: 0, whiteSpace: 'pre-wrap' }}>
          {JSON.stringify({
            server: { desktopOnline: true, disciplineMode: true },
            permissions: {
              goalScope: peer?.goalScope ?? 'off',
              attachments: Boolean(peer?.attachments),
              ruleScope: peer?.ruleScope ?? (peer?.rules ? 'collab' : 'off'),
              emergency: Boolean(peer?.emergency),
            },
            todayGoals: peer?.goalScope === 'all'
              ? {status:'complete', ...readGoalPage(state, {action:'vigil_list_goals'}, {peerId:peer.id,scope:'all'})}
              : {status:'denied'},
            activeGrants: [{ id: 'demo-grant-1', grantId: 'TG-DEMO', target: 'steam', kind: 'app', remainingMinutes: 15 }],
            pendingRequests: [{ id: 'dev-req-demo', target: 'bilibili.com', kind: 'domain', canConfirm: true }],
            ...(peer?.emergency ? { pendingEmergency: [] } : {}),
            conflictExample: { code: 'CONFLICT_REVISION', retryable: true, currentRevision: 5 },
          }, null, 2)}
        </pre>
      </section>
    </div>

    <div className="dev-assistant-pane" hidden={tab !== 'goals'}>
      <AssistantToolsDemo key={JSON.stringify([peer?.id, peer?.goalScope, peer?.rules, peer?.emergency, peer?.attachments])} peer={peer} />
      <GoalChanges goals={{ state, dispatch, error }} panel={panel} show={show} />
      <div className="goal-heading">
        <strong>今日目标 {unread.size > 0 && <b className="goal-unread-count">{unread.size}</b>}</strong>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          const plan = Date.now() + 3600000;
          void dispatch({type:'receive', batch:{stream:'preview',events:[{
            action:'add_goal', goalId:'sample-'+seq, peerId:'demo', actor:'示例助手',
            at:Date.now(), seq, name:'准备分享', rows:[
              {name:'准备分享', ordered:true, plan, planEnd:plan+1800000, remind:[15,0], repeat:'weekly', note:'带上讲义'},
              {name:'整理提纲', parent:0},
            ],
          }]}});
        }}>模拟整组新增</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'add_goal', goalId: 'sample-' + seq, peerId: 'demo', actor: '示例助手',
            at: Date.now(), seq, name: '小组讨论', rows: [{ name: '小组讨论', missingTime: true }],
          }] } });
        }}>模拟漏填</button>
        <button className="btn btn-primary btn-sm" disabled={!writable} onClick={() => dispatch(delivery(state))}>
          <Plus size={14} /> 模拟新增
        </button>
      </div>
      {tasks.filter(t=>!t.parentId).map(task => {
        const expectation = demoExpectation(task);
        const allowance = describeGoalAllowance(task, credentials);
        return <article key={task.id} className="goal-entry goal-heading">
        <strong>{unread.has(task.id) && <span title="助手未读">🤖 </span>}{task.name} · {task.missingTime ? '待补时间' : typeof task.plan === 'number' ? '已安排' : '无时间'}{expectation && <span className="gt-expect" title="示例数据，仅在本演示中生效"> · {expectation}{allowance !== 'empty' ? ` · ${allowance === 'authorized' ? '已授权' : '未授权'}` : ''}</span>}</strong>
        {task.missingTime && <button disabled={!writable} className="btn btn-sm" onClick={() => {
          const plan = new Date().setHours(14, 0, 0, 0);
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'schedule_goal', goalId: task.id, peerId: 'demo', actor: '示例助手',
            at: Date.now(), seq: (state.received.preview ?? 0) + 1, name: '',
            baseRevision: state.goals.find(g => g.id === task.id)?.revision, plan, planEnd: plan + 1800000,
          }] } });
        }}>模拟补齐</button>}
        <button className="btn btn-sm" onClick={() => show({ kind: 'history', id: task.id })}>
          <History size={14} /> 查看历史
        </button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => applyDemoExpectation(task, false)}>模拟设置预期</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => applyDemoExpectation(task, true)}>模拟清空预期</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => dispatch(delivery(state, task.id))}>模拟改名</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'append_goal', goalId: task.id, peerId: 'demo', actor: '示例助手', at: Date.now(), seq,
            name: '补充条目', baseRevision: state.goals.find(g => g.id === task.id)?.revision,
            rows: [{ id: task.id + ':demo-' + seq, name: '补充条目' }],
          }] } });
        }}>模拟追加</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'delete_goal', goalId: task.id, peerId: 'demo', actor: '示例助手', at: Date.now(), seq,
            name: '', baseRevision: state.goals.find(g => g.id === task.id)?.revision,
          }] } });
        }}>模拟删除</button>
      </article>;
      })}
      <p className="companion-note dev-assistant-foot">关闭这个对话框会清空演示数据；示例助手被移除或关闭「目标管理」后，这些操作会被禁用。「模拟设置预期」会为演示目标生成开发预览用的模拟凭据（显示已授权），「模拟清空预期」会一并撤销；两者只修改本演示中的示例目标，不会连接真实服务。</p>
    </div>
    {demoEmergency && (
      <EmergencyModal
        open
        demo
        agentName="示例助手"
        agentOnline={presenceMode === 'online'}
        serverOnline
        lastAgentSeenAt={demoLastSeen(presenceMode)}
        emergency={demoEmergency}
        onClose={() => setDemoEmergency(undefined)}
        onStart={async (reason, target) => {
          setDemoEmergency({ ...buildDemoEmergency('sent'), reason, target });
        }}
        onCancel={async () => {
          setDemoEmergency(undefined);
        }}
        simulate={async (decision) => {
          const now = Date.now();
          setDemoEmergency((prev) => {
            if (!prev) return prev;
            const { machineAcks: _ignored, ...rest } = prev;
            if (decision === 'receive') {
              return { ...rest, phase: 'waiting', receivedAt: now, waitEndsAt: now + 60_000 };
            }
            if (decision === 'deny') {
              return { ...rest, phase: 'denied', decidedBy: 'guardian' };
            }
            if (decision === 'timeout') {
              return { ...rest, phase: 'auto_released', decidedBy: 'timeout', releaseEndsAt: now + 30 * 60_000 };
            }
            return { ...rest, phase: 'approved', decidedBy: 'guardian', releaseEndsAt: now + 30 * 60_000 };
          });
        }}
      />
    )}
  </dialog>;
}
