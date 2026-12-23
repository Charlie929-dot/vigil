import { useEffect, useRef, useState } from 'react';
import { History, Plus, X } from 'lucide-react';
import { unreadGoals, activeTasks, migrateGoals, updateGoals, type GoalAction, type GoalState } from '../engine/goals';
import type { CompanionStatus } from '../types';
import { CompanionPanel } from './CompanionPanel';
import { GoalChanges, type GoalPanel } from './GoalChanges';

// Only the delivery boundary is simulated. Use the same reducer, permissions UI,
// change list and rollback controls as the desktop client, entirely in memory.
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

function createManager() {
  const peer = { id: 'demo', name: '示例助手', goals: true, rules: false, emergency: false };
  let paired = true;
  let joinUntil = 0;
  let joined = false;
  let verified = false;
  const relay: NonNullable<CompanionStatus['relay']> = {phase:'off', demo:true, address:'relay.example',
    expiry: Date.now()+10*86400000, fingerprint:'示例助手指纹', hostFingerprint:'示例主机指纹'};
  let lastSeen = Date.now();
  return async (input: unknown): Promise<CompanionStatus> => {
    const { action, id } = input as { action: string; id?: string };
    if (id === 'reverse' && action === 'revoke') joined = false;
    else if (id === 'reverse' && action.startsWith('enable')) throw new Error('演示助手仅模拟配对与撤销。');
    else
    switch (action) {
      case 'enable_emergency': case 'disable_emergency': peer.emergency = action === 'enable_emergency'; break;
      case 'enable_goals': case 'disable_goals': peer.goals = action === 'enable_goals'; break;
      case 'enable_rules': case 'disable_rules': peer.rules = action === 'enable_rules'; break;
      case 'relay_refresh': break;
      case 'relay_start': relay.phase = 'online'; break;
      case 'relay_stop': relay.phase = 'off'; break;
      case 'relay_demo': relay.phase = relay.phase === 'online' ? 'retry' : 'online'; relay.attempts = 1; break;
      case 'verify_local':
        verified = !verified;
        lastSeen = Date.now();
        if (!verified) throw new Error('模拟端口不可达，请检查服务后重试。');
        break;
      case 'open_join': joinUntil = Date.now() + 180000; break;
      case 'approve': joined = true; joinUntil = 0; break;
      case 'close_join': case 'reject': joinUntil = 0; break;
      case 'revoke': paired = false; break;
      case 'list': break;
      default: throw new Error('演示不会生成邀请或凭证。真实配对请在桌面端操作。');
    }
    return { relay:{...relay}, active: [...(paired ? [{ ...peer, lastSeen, reportedRoute: verified ? 'serve' as const : 'loopback' as const }] : []),
      ...(joined ? [{ id:'reverse', name:'远端示例助手', goals:false }] : [])],
      joinUntil: joinUntil > Date.now() ? joinUntil : undefined,
      pending: joinUntil > Date.now() ? [{id:'reverse', reverse:true, status:'pending', name:'远端示例助手', code:'628413', expires:joinUntil}] : [], enabled: true, localUrl: '仅供演示' };
  };
}

export function DevAssistantPreview({ close }: { close: () => void }) {
  const [manage] = useState(createManager);
  const [writable, setWritable] = useState(false);
  const [state, setState] = useState(createExample);
  const [panel, show] = useState<GoalPanel>();
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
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
  return <dialog ref={dialog} className="goal-dialog dev-assistant" aria-labelledby="preview-title"
    onKeyDown={e => e.stopPropagation()} onClose={e => { if (e.target === e.currentTarget) close(); }}>
    <header className="goal-heading">
      <h2 id="preview-title">助手同步 · 开发演示</h2>
      <button aria-label="关闭演示" className="icon-btn" onClick={() => dialog.current?.close()}><X size={16} /></button>
    </header>
    <p>示例助手把 50 个单词改成了 30 个。试试查看历史、恢复旧版本，再模拟改名。关闭后清空示例，不影响你的目标和探索进度。</p>
    <GoalChanges goals={{ state, dispatch, error, tasks }} panel={panel} show={show} />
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
    {tasks.filter(t=>!t.parentId).map(task => <article key={task.id} className="goal-entry goal-heading">
      <strong>{unread.has(task.id) && <span title="助手未读">🤖 </span>}{task.name} · {task.missingTime ? '待补时间' : typeof task.plan === 'number' ? '已安排' : '无时间'}</strong>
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
    </article>)}
    <h3>外部助手</h3>
    <CompanionPanel standalone manage={manage} copy={text => navigator.clipboard.writeText(text)}
      onStatusChange={status => setWritable(!!status.active[0]?.goals)} />
    <small>真实配对和推送需要运行桌面端（npm run dev:app）。</small>
  </dialog>;
}
