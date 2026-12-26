import { useEffect, useRef, useState } from 'react';
import { History, Plus, X } from 'lucide-react';
import { companionSummary } from '../engine/companionView';
import { unreadGoals, activeTasks, migrateGoals, updateGoals, type GoalAction, type GoalState } from '../engine/goals';
import { copyBrowserText } from '../engine/tourFrame';
import type { AppGroup, CompanionStatus, EmergencyState, FocusTask } from '../types';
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

type DemoPeer = { id: string; name: string; goals?: boolean; rules?: boolean; emergency?: boolean };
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
  let peers: DemoPeer[] = [{ id: 'demo', name: '示例助手', goals: true, rules: false, emergency: false }];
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
      case 'enable_goals':
      case 'disable_goals':
      case 'enable_rules':
      case 'disable_rules': {
        const peer = peers.find((item) => item.id === id);
        if (!peer) throw new Error('演示助手不存在或已移除。');
        const key = act.split('_')[1] as 'goals' | 'rules' | 'emergency';
        peer[key] = act.startsWith('enable');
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
            id: item.reverse ? `demo-remote-${now}` : `demo-peer-${now}`,
            name: item.name,
            goals: !item.reverse,
            emergency: !item.reverse,
            rules: false,
          },
        ];
        if (!item.reverse) inviteUntil = 0;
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

const DEMO_APP_GROUP_LABELS: Record<string, string> = { study: '学习工具' };
const DEMO_APP_GROUPS: AppGroup[] = Object.entries(DEMO_APP_GROUP_LABELS).map(([id, label]) => ({
  id, label, apps: [], start: '00:00', end: '00:00', minutes: 0, usedMinutes: 0, color: '#000000',
}));

function demoExpectation(task: FocusTask) {
  const parts = [
    ...(task.expectedAppGroupId ? [DEMO_APP_GROUP_LABELS[task.expectedAppGroupId] ?? task.expectedAppGroupId] : []),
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
    ...(clear ? {} : { expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] }),
  }] } };
}

export function DevAssistantPreview({ close }: { close: () => void }) {
  const [presenceMode, setPresenceMode] = useState<DemoPresence>('online');
  const presenceRef = useRef<DemoPresence>('online');
  presenceRef.current = presenceMode;
  const [manage] = useState(() => createManager(() => presenceRef.current));
  const [demoEmergency, setDemoEmergency] = useState<EmergencyState>();
  const [tab, setTab] = useState<'companion' | 'goals'>('companion');
  const [writable, setWritable] = useState(false);
  const [state, setState] = useState(createExample);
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
  const copy = (text: string) => copyBrowserText(text);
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
        standalone
        paused={tab !== 'companion'}
        manage={manage}
        copy={copy}
        onStatusChange={status => setWritable(!!status.active.some(peer => peer.goals))}
      />
      <p className="companion-note dev-assistant-foot">
        演示支持：复制提示词生成模拟邀请（核对码 {DEMO_CODE}）、确认或拒绝、主动申请、重新连接（自动替换旧凭证）、权限开关、移除，以及诊断与中继的模拟开关。
      </p>
    </div>

    <div className="dev-assistant-pane" hidden={tab !== 'goals'}>
      <GoalChanges goals={{ state, dispatch, error }} panel={panel} show={show} appGroups={DEMO_APP_GROUPS} />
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
        return <article key={task.id} className="goal-entry goal-heading">
        <strong>{unread.has(task.id) && <span title="助手未读">🤖 </span>}{task.name} · {task.missingTime ? '待补时间' : typeof task.plan === 'number' ? '已安排' : '无时间'}{expectation && <span className="gt-expect" title="示例数据，仅在本演示中生效"> · {expectation}</span>}</strong>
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
        <button className="btn btn-sm" disabled={!writable} onClick={() => dispatch(expectationAction(state, task, false))}>模拟设置预期</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => dispatch(expectationAction(state, task, true))}>模拟清空预期</button>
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
      <p className="companion-note dev-assistant-foot">关闭这个对话框会清空演示数据；示例助手被移除或关闭「写入今日小目标」后，这些操作会被禁用。「模拟设置预期」与「模拟清空预期」只修改本演示中的示例目标，不会连接真实服务。</p>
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
