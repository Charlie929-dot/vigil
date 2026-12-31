import { useContext, useEffect, useRef, useState } from 'react';
import { History, Plus, X } from 'lucide-react';
import { unreadGoals, activeTasks, type GoalAction, type GoalState } from '../engine/goals';
import { devSim, type DemoAdapterVersionMode } from '../engine/devDesktopSim';
import type { useGoals } from '../engine/useGoals';
import { copyBrowserText } from '../engine/tourFrame';
import type { CompanionStatus, EmergencyState, FocusTask, GoalExpectationCredential } from '../types';
import { previewCreation } from '../../server/assistant-dispatch.mjs';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import { CATALOG_REVISION, discover } from '../../server/assistant-discovery.mjs';
import { VIGIL_VERSION } from '../../server/version.mjs';
import { readGoalPage } from '../engine/assistantQuery';
import { AttachmentPreviewContext } from './GoalAttachments';
import { describeGoalAllowance } from '../engine/goalExpectationAllowances';

import { CompanionPanel } from './CompanionPanel';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import { GoalChanges, type GoalPanel } from './GoalChanges';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';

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

type DemoPeer = CompanionStatus['active'][number];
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
    reason: '紧急查资料',
    receivedAt: undefined, machineAcks: [],
  };
  if (stage === 'machine_ack') {
    return {
      ...base,
      machineAcks: [
        {
          peerId: 'demo',
          peerName: '学习助手',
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

function AssistantToolsDemo({ peer, goals, state, online, setOnline }: {
  peer?: DemoPeer;
  goals: ReturnType<typeof useGoals>;
  state: GoalState;
  online: boolean;
  setOnline: (next: boolean) => void;
}) {
  const attachments = useContext(AttachmentPreviewContext);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [result, setResult] = useState('');
  const access = { peerId: peer?.id ?? '', scope: peer?.goalScope ?? 'off' };
  const info = discover({ paired: !!peer, scope: access.scope, rules: peer?.rules, ruleScope: peer?.ruleScope,
    attachments: peer?.attachments, emergency: peer?.emergency, desktop: online, accessRevision: `${access.scope}:${peer?.ruleScope ?? ''}` });
  const [draft, setDraft] = useState<string>();
  const canRead = online && !!attachments && info.tools.some(t => t.name === 'vigil_attachment_read');
  const enabled = online && info.tools.some(t => t.name === 'vigil_list_goals');
  const tasks = activeTasks(state);
  const english = tasks.find(t => t.id === 'dev-english');
  const split = tasks.some(task => task.parentId === english?.id && !!english);
  async function seed() {
    if (english || busy || !enabled) return;
    setBusy(true);
    try {
      const id = 'dev-english';
      if (!await goals.dispatch({ type: 'add', id, name: '英语学习' })) throw Error('请先恢复已归档或删除的英语学习目标');
      if (!mounted.current) return;
      if (!await goals.dispatch({ type: 'tree', op: 'edit', ids: [id], patch: { note: '先听第 3 段，再核对原文' } })) throw Error('备注写入失败');
      if (!mounted.current) return;
      await goals.dispatch({ type: 'tree', op: 'round', name: '英语学习', seconds: 1500,
        ids: [id], credits: new Map([[id, 1500]]) });
    } catch (err) {
      if (mounted.current) setResult(String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function file(action: 'list' | 'upload' | 'save') {
    if (!canRead || !english || !attachments || !peer || busy) return;
    setBusy(true);
    try {
      const goalId = english.id;
      const api = attachments.goalAttachments;
      if (action === 'list') {
        const { items } = await api({ goalId, action });
        if (mounted.current) setResult(items?.map(i => i.name).join('、') || '暂无资料');
      } else if (action === 'upload') {
        const { item } = await api({ goalId, action, name: '复习.txt' });
        if (!item || !mounted.current) return;
        await api({ goalId, action: 'edit', attachmentId: item.id });
        if (mounted.current) setDraft(item.id);
      } else if (draft) {
        const { items } = await api({ goalId, action: 'list' });
        if (!mounted.current) return;
        await api({ goalId, action, attachmentId: draft, baseRevision: items?.find(i => i.id === draft)?.revision });
        if (mounted.current) { setDraft(undefined); setResult('已回存至英语学习的资料库'); }
      }
    } catch (err) {
      if (mounted.current) setResult(String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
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
  async function run(action: 'trial' | 'split' | 'conflict' | 'history') {
    if (!enabled || !english || !peer || busy) return;
    const authorized = () => mounted.current && devSim.canWriteGoals(peer.id);
    setBusy(true);
    try {
      const revision = state.goals.find(g => g.id === english.id)?.revision;
      if (action === 'conflict' && !await goals.dispatch({
        type: 'tree', op: 'edit', ids: [english.id], patch: { note: '我刚更新了计划' },
      })) throw Error('本机编辑失败');
      if (!authorized()) throw Error('ACCESS_DENIED');
      const cmd = action === 'split'
        ? { action: 'vigil_create_goal', name: '听力', parentId: english.id, baseRevision: revision }
        : action === 'history' ? { action: 'vigil_focus_history', goalId: english.id }
        : { action: 'vigil_update_goal', goalId: english.id, patch: { ordered: true }, note: '先复习听力',
            baseRevision: revision, dryRun: action === 'trial' };
      const result = await goals.runAssistant({
        ...cmd, id: crypto.randomUUID(), peerId: peer.id, actorName: peer.name,
        expires: Date.now() + 30000, fingerprint: JSON.stringify(cmd),
      }, authorized, async () => authorized());
      if (!authorized()) return;
      setResult(action === 'trial' ? '桌面试运行通过，备注未修改。'
        : action === 'history' ? JSON.stringify(result) : '已同步，原目标已更新。');
    } catch (err) {
      if (mounted.current) setResult(String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return <section className="goal-entry">
    <div className="goal-heading">
      <strong>工具发现 · {peer?.name ?? '未配对'}</strong>
      <button className="btn btn-sm" onClick={() => { setOnline(!online); setResult(''); }} data-tool="command">
        {online ? '模拟桌面离线' : '恢复在线'}
      </button>
    </div>
    <p className="companion-note" role="status">
      {info.tools.length} 个已发现工具 · {!online ? '桌面离线，恢复在线后可继续试运行和复盘。' : enabled
        ? '全部目标 · 可整理手写目标并复盘。' : '在「连接与权限」选择「全部目标」后可整理手写目标并复盘。'}
    </p>
    {enabled && <details>
      <summary data-tool="command">查看本次调用随附的今日目标与备注</summary>
      {readGoalPage(state, {action:'vigil_list_goals'}, access).items.map(item => {
        const noteList = Array.isArray(item.notes) ? item.notes as Array<{ text?: string }> : [];
        const noteText = noteList.map(n => n?.text).filter(Boolean).join(' / ') || '暂无备注';
        return <p key={String(item.goalId)}>{String(item.name)} · {noteText}</p>;
      })}
    </details>}
    <details><summary data-tool="command">查看工具与更新说明</summary>
      <p className="companion-note">{info.changes.join(' ')}</p>
      <p className="companion-note" style={{ overflowWrap: 'anywhere' }}>{info.tools.map(t => t.name).join(' · ')}</p>
    </details>
    <button className="btn btn-sm" disabled={busy || !enabled || !!english} onClick={seed} data-tool="command">注入英语学习目标</button>
    {english && enabled && <p>手写目标 · 英语学习　{english.note}</p>}
    {english && canRead && <div className="goal-buttons">
      <button className="btn btn-sm" disabled={busy} onClick={() => file('list')} data-tool="command">读取目标资料</button>
      <button className="btn btn-sm" disabled={busy || !!draft} onClick={() => file('upload')} data-tool="command">上传复习资料</button>
      <button className="btn btn-sm" disabled={busy || !draft} onClick={() => file('save')} data-tool="command">回存副本</button>
    </div>}
    <div className="goal-buttons">
      <button className="btn btn-sm" disabled={!enabled} onClick={previewDay} data-tool="command">{corrected?'修正并重新预检':'预检整天计划'}</button>
      <button className="btn btn-sm" disabled={busy || !enabled || !english} onClick={() => run('trial')} data-tool="command">试运行单项修改</button>
      <button className="btn btn-sm" disabled={busy || !enabled || !english || split} onClick={() => run('split')} data-tool="command">添加听力步骤</button>
      <button className="btn btn-sm" disabled={busy || !enabled || !english} onClick={() => run('history')} data-tool="command">专注复盘</button>
      <button className="btn btn-sm" disabled={busy || !enabled || !english} onClick={() => run('conflict')} data-tool="command">模拟同时编辑</button>
    </div>
    <span role="status" className="companion-note">{result}</span>
  </section>;
}

export function DevAssistantPreview({ close, goals, state }: {
  close: () => void;
  goals: ReturnType<typeof useGoals>;
  state: GoalState;
}) {
  const [presenceMode, setPresenceMode] = useState<DemoPresence>(() => devSim.getPresence());
  const [adapterVersionMode, setAdapterVersionMode] = useState<DemoAdapterVersionMode>(() => devSim.getAdapterVersionMode());
  const [manage] = useState(() => devSim.manageCompanions.bind(devSim));
  const [online, setOnline] = useState(true);
  async function injectEmergency(stage: DemoEmergencyStage) {
    try {
      await devSim.applySnapshotPatch({ emergency: buildDemoEmergency(stage) });
      if (!dialog.current?.open) return;
      close();
      devDesktopBridge?.emitNavigate({ openEmergency: true });
    } catch (err) {
      if (dialog.current?.open) setError(String(err));
    }
  }
  const [tab, setTab] = useState<'companion' | 'goals'>('companion');
  const [peer, setPeer] = useState<DemoPeer>();
  const [seen, setSeen] = useState<Record<string,number>>({});
  const [sample, setSample] = useState('');
  const writable = online && peer?.goalScope === 'all' && peer.goals && presenceMode === 'online';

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
    void devSim.currentSnapshot().then(snapshot => {
      if (el.open) setCredentials(snapshot?.goalExpectationCredentials ?? []);
    });
    return () => {
      if (el.open) {
        ignoreClose.current = true;
        closeDialog(el);
      }
    };
  }, []);
  const tasks = activeTasks(state);
  const unread = new Set(unreadGoals(state).map(g => g.id));
  async function applyDemoExpectation(task: FocusTask, clear: boolean) {
    if (!await dispatch(expectationAction(state, task, clear))) return;
    try {
      const saved = await devSim.setGoalCredential(task.id, clear);
      if (dialog.current?.open) setCredentials(saved);
    } catch (err) {
      if (dialog.current?.open) setError(String(err));
    }
  }
  async function dispatch(action: GoalAction | 'reset') {
    if (action !== 'reset' && action.type !== 'receive') return goals.dispatch(action);
    if (!writable || !peer || action === 'reset') return false;
    if (!dialog.current?.open || !devSim.canWriteGoals(peer.id)) return false;
    const events = action.batch.events.map(event => ({ ...event, peerId: peer.id, actor: peer.name }));
    const ok = await goals.dispatch({ type: 'receive', batch: { ...action.batch, events } });
    if (dialog.current?.open) setError(ok ? '' : '目标写入失败');
    return ok;
  }
  const copy = copyBrowserText;
  return <dialog ref={dialog} className="goal-dialog dev-assistant" aria-labelledby="preview-title"
    {...backdrop} onKeyDown={e => e.stopPropagation()} onClose={e => {
      if (ignoreClose.current) {
        ignoreClose.current = false;
        return;
      }
      if (e.target === e.currentTarget) close();
    }}>
    <header className="goal-heading dev-assistant-head">
      <div>
        <h2 id="preview-title">开发者工具 · 助手事件</h2>
        <p className="companion-note">连接与目标投递使用当前开发工作区。试运行只校验，不提交修改，不连接外部服务。</p>
      </div>
      <button aria-label="关闭演示" className="icon-btn" onClick={() => closeDialog(dialog.current)} data-tool="command"><X size={16} /></button>
    </header>

    <div className="companion-subtabs dev-assistant-tabs" role="tablist" aria-label="演示内容">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'companion'}
        className={`pill-choice sm ${tab === 'companion' ? 'active' : ''}`}
        onClick={() => setTab('companion')} data-tool="command"
      >
        连接与权限
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'goals'}
        className={`pill-choice sm ${tab === 'goals' ? 'active' : ''}`}
        onClick={() => setTab('goals')} data-tool="command"
      >
        目标同步
      </button>
    </div>

    <div className="dev-assistant-pane" hidden={tab !== 'companion'}>
      <section className="emg-demo-box" aria-label="心跳与应急投递模拟" style={{ marginBottom: 12 }}>
        <div className="emg-demo-head">
          <span>本地模拟 · 心跳与应急三阶段</span>
          <small>更新当前开发工作区，不发送真实消息</small>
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
              onClick={() => {
                setPresenceMode(mode);
                devSim.setPresence(mode);
              }} data-tool="command"
            >
              {label}
            </button>
          ))}
        </div>
        <div className="emg-demo-actions">
          <button type="button" className="btn btn-sm" onClick={() => injectEmergency('sent')} data-tool="command">
            等待送达助手机器
          </button>
          <button type="button" className="btn btn-sm" onClick={() => injectEmergency('machine_ack')} data-tool="command">
            助手机器已收到（未计时）
          </button>
          <button type="button" className="btn btn-sm" onClick={() => injectEmergency('received')} data-tool="command">
            助手已收到（60 秒审批中）
          </button>
        </div>
        <div className="emg-demo-actions" style={{ marginTop: 8 }}>
          {([
            ['matched', '版本一致'],
            ['version_outdated', '适配器版本落后'],
            ['catalog_mismatch', '目录修订号不一致'],
            ['server_outdated', '桌面端版本偏旧'],
            ['unknown', '未上报版本'],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`pill-choice sm ${adapterVersionMode === mode ? 'active' : ''}`}
              aria-pressed={adapterVersionMode === mode}
              onClick={() => {
                setAdapterVersionMode(mode);
                devSim.setAdapterVersionMode(mode);
                void manage({ action: 'list' }).then(status => {
                  if (dialog.current?.open) {
                    setPeer(status.active.find(p => p.goalScope === 'all')
                      ?? status.active.find(p => p.goals) ?? status.active[0]);
                  }
                });
              }} data-tool="command"
            >
              {label}
            </button>
          ))}
        </div>
      </section>
      <button type="button" className="btn btn-sm" onClick={() => {
        void devSim.addStudyPeer().then(status => {
          if (dialog.current?.open) {
            setPeer(status.active.find(item => item.id === 'study'));
            setTab('goals');
          }
        });
      }} data-tool="command">注入已配对学习助手</button>
      <CompanionPanel
        key={adapterVersionMode}
        simulated
        standalone
        paused={tab !== 'companion'}
        manage={manage}
        copy={copy}
        onStatusChange={status => setPeer(status.active.find(p => p.goalScope === 'all')
          ?? status.active.find(p => p.goals) ?? status.active[0])}
      />
      <p className="companion-note dev-assistant-foot">
        配对和权限与设置同步。请使用隔离数据，切勿粘贴真实凭证。
      </p>
      <section className="companion-panel-card" aria-label="模拟 vigil_status 总览与错误回执">

        <div className="companion-card-head">
          <strong>vigil_status 总览与错误回执 · 模拟</strong>
          <span className="chip">模拟数据</span>
        </div>
        <p className="companion-note">
          展示外部助手调用 <code>vigil_status</code>（按当前权限裁剪）、适配器版本不一致升级提醒与 409 版本冲突结构化回执的样例，不连接真实服务。
        </p>
        <pre className="companion-break" style={{ fontSize: 11.5, margin: 0, whiteSpace: 'pre-wrap' }}>
          {JSON.stringify({
            server: {
              version: VIGIL_VERSION,
              catalogRevision: CATALOG_REVISION,
              desktopOnline: online,
              disciplineMode: true,
            },
            permissions: {
              goalScope: peer?.goalScope ?? 'off',
              attachments: Boolean(peer?.attachments),
              ruleScope: peer?.ruleScope ?? (peer?.rules ? 'collab' : 'off'),
              emergency: Boolean(peer?.emergency),
            },
            ...(peer?.adapterUpgrade ? { adapterUpgrade: peer.adapterUpgrade } : {}),
            todayGoals: writable && peer
              ? {status:'complete', ...readGoalPage(state, {action:'vigil_list_goals', status:'active', summary:true}, {peerId:peer.id,scope:'all'})}
              : {status:'denied'},
            ...(peer?.emergency ? { pendingEmergency: [] } : {}),
            conflictExample: {
              status: 'failed',
              error: 'REVISION_CONFLICT',
              retryable: false,
              currentRevision: 5,
              revisionField: 'baseRevision',
              latestSnapshot: { rootId: 'goal-1', revision: 5, name: '写周报', done: false, childCount: 2 },
            },
            rateLimitExample: { code: 'QUEUE_FULL', retryable: true, retryAfterMs: 5000 },
          }, null, 2)}
        </pre>
      </section>
    </div>

    <div className="dev-assistant-pane" hidden={tab !== 'goals'}>
      <section className="companion-panel-card" aria-label="模拟目标近况">
        <strong>目标近况与历史 · 模拟</strong>
        <p>注入学习助手和目标后查看。真实查询需要桌面在线并授权全部目标。</p>
        <div className="emg-demo-actions">
          <button data-tool="command" className="btn btn-sm" disabled={!writable} onClick={()=>{
            if(!peer || !writable) return;
            const page=readGoalPage(state,{action:'vigil_list_goals',status:'active',summary:true,recentSince:seen[peer.id]??0},{peerId:peer.id,scope:'all'});
            if('changes' in page){
              setSample(page.changes?.join('\n') || '近 24 小时没有新的目标变更');
              setSeen({...seen,[peer.id]:page.seenThrough??0});
            }
          }}>查看近况并标为已读</button>
          <button data-tool="command" className="btn btn-sm" disabled={!writable || !state.goals.length} onClick={()=>{
            if(!peer || !writable) return;
            const page=readGoalPage(state,{action:'vigil_list_goals',rootId:state.goals[0].id,history:true},{peerId:peer.id,scope:'all'});
            setSample(page.items.map(item=>item.change).join('\n') || '没有保留的版本');
          }}>查看首个目标历史</button>
        </div>
        {writable && sample && <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',font:'inherit',lineHeight:1.7,maxHeight:240,overflowY:'auto'}}>{sample}</pre>}
      </section>
      <AssistantToolsDemo key={JSON.stringify([peer?.id, peer?.goalScope, peer?.rules, peer?.emergency, peer?.attachments])} peer={writable ? peer : undefined} goals={goals} state={state} online={online} setOnline={setOnline} />
      <GoalChanges goals={{ state, dispatch, error: error || goals.error }} panel={panel} show={show} />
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
        }} data-tool="command">模拟整组新增</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'add_goal', goalId: 'sample-' + seq, peerId: 'demo', actor: '示例助手',
            at: Date.now(), seq, name: '小组讨论', rows: [{ name: '小组讨论', missingTime: true }],
          }] } });
        }} data-tool="command">模拟漏填</button>
        <button className="btn btn-primary btn-sm" disabled={!writable} onClick={() => dispatch(delivery(state))} data-tool="command">
          <Plus size={14} /> 模拟新增
        </button>
      </div>
      {tasks.filter(t => !t.parentId && peer && state.goals.some(g => g.id === t.id && g.owner === peer.id)).map(task => {
        const expectation = demoExpectation(task);
        const allowance = describeGoalAllowance(task, credentials);
        return <article key={task.id} className="goal-entry goal-heading">
        <strong>{unread.has(task.id) && <span title="助手未读">🤖 </span>}{task.name} · {task.missingTime ? '待补时间' : typeof task.plan === 'number' ? '已安排' : '无时间'}{expectation && <span className="gt-expect" title="开发工作区"> · {expectation}{allowance !== 'empty' ? ` · ${allowance === 'authorized' ? '已授权' : '未授权'}` : ''}</span>}</strong>
        {task.missingTime && <button disabled={!writable} className="btn btn-sm" onClick={() => {
          const plan = new Date().setHours(14, 0, 0, 0);
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'schedule_goal', goalId: task.id, peerId: 'demo', actor: '示例助手',
            at: Date.now(), seq: (state.received.preview ?? 0) + 1, name: '',
            baseRevision: state.goals.find(g => g.id === task.id)?.revision, plan, planEnd: plan + 1800000,
          }] } });
        }} data-tool="command">模拟补齐</button>}
        <button className="btn btn-sm" onClick={() => show({ kind: 'history', id: task.id })} data-tool="command">
          <History size={14} /> 查看历史
        </button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => applyDemoExpectation(task, false)} data-tool="command">模拟设置预期</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => applyDemoExpectation(task, true)} data-tool="command">模拟清空预期</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => dispatch(delivery(state, task.id))} data-tool="command">模拟改名</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'append_goal', goalId: task.id, peerId: 'demo', actor: '示例助手', at: Date.now(), seq,
            name: '补充条目', baseRevision: state.goals.find(g => g.id === task.id)?.revision,
            rows: [{ id: task.id + ':demo-' + seq, name: '补充条目' }],
          }] } });
        }} data-tool="command">模拟追加</button>
        <button className="btn btn-sm" disabled={!writable} onClick={() => {
          const seq = (state.received.preview ?? 0) + 1;
          void dispatch({ type: 'receive', batch: { stream: 'preview', events: [{
            action: 'delete_goal', goalId: task.id, peerId: 'demo', actor: '示例助手', at: Date.now(), seq,
            name: '', baseRevision: state.goals.find(g => g.id === task.id)?.revision,
          }] } });
        }} data-tool="command">模拟删除</button>
      </article>;
      })}
      <p className="companion-note dev-assistant-foot">新增、改名、预期和删除会更新今日目标。仅列出当前助手写入的目标。</p>
    </div>
  </dialog>;
}
