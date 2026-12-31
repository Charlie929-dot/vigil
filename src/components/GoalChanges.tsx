import { alarmLabel, periods, reminderMinutes } from '../engine/planAlerts';
import {containingGoal} from '../engine/goals';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, Clock3, History, Inbox, RotateCcw, Trash2, X } from 'lucide-react';
import { unreadGoals } from '../engine/goals';
import type { FocusTask, GoalEvent } from '../types';
import { latest, retentionMs, rollbackItems, type Goal, type GoalState } from '../engine/goals';
import type { GoalDispatch, useGoals } from '../engine/useGoals';
import { formatFocusVerbose, goalRoundsForTask } from '../engine/focusLedger';
import { describeGoalExpectation } from '../engine/focusStatus';
import { preferences } from '../engine/tourFrame';
import '../styles/goals.css';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';

function resolveActorLabel(actor: string, actorId?: string) {
  if (actorId) {
    try {
      const alias = preferences.getItem('agent-alias:' + actorId);
      if (alias) return alias;
    } catch { /* ignore */ }
  }
  return actor || '外部助手';
}

export type GoalPanel = { kind: 'changes' | 'trash' } | { kind: 'history'; id: string; back?: boolean };
type Show = (panel?: GoalPanel) => void;

const stamp = (at: number) => new Date(at).toLocaleString('zh-CN', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function TextDiff({ before, after }: { before: string; after: string }) {
  // Keep quantities together, e.g. highlight "50" → "30" in a study plan.
  const tokens = (s: string) => s.match(/\d+(?:\.\d+)?|./gu) ?? [];
  const a = tokens(before), b = tokens(after);
  let start = 0, end = 0;
  const n = Math.min(a.length, b.length);
  while (start < n && a[start] === b[start]) start++;
  while (end < n - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return <div className="goal-diff">
    <div className="goal-minus">− {a.slice(0, start)}<del>{a.slice(start, a.length - end)}</del>{a.slice(a.length - end)}</div>
    <div className="goal-plus">+ {b.slice(0, start)}<ins>{b.slice(start, b.length - end)}</ins>{b.slice(b.length - end)}</div>
  </div>;
}

type ExpectationFields = Pick<FocusTask, 'expectedApps' | 'expectedDomains'>;

function sameExpectation(before: FocusTask, after: FocusTask): boolean {
  const a = [...new Set(before.expectedDomains ?? [])].sort();
  const b = [...new Set(after.expectedDomains ?? [])].sort();
  return JSON.stringify(before.expectedApps) === JSON.stringify(after.expectedApps)
    && a.length === b.length
    && a.every((domain, i) => domain === b[i]);
}

function expectationSummary(task: ExpectationFields): string {
  const { summary } = describeGoalExpectation(task);
  return summary ? '预期：' + summary : '未设置预期';
}

function ItemDiff({ before, after }: { before: FocusTask[]; after: FocusTask[] }) {
  const formatRemind = (row: FocusTask) => {
    const list = reminderMinutes(row.remind);
    return list.length ? list.map(alarmLabel).join('、') : '不提醒';
  };
  const formatRepeat = (row: FocusTask) => periods[row.repeat ?? 'none'];
  return <div className="goal-diff">
    {before.filter(t => !after.some(next => next.id === t.id)).map(t =>
      <div className="goal-minus" key={t.id}>− {t.name} · {t.done ? '已完成' : '未完成'}</div>)}
    {after.map(t => {
      const prev = before.find(old => old.id === t.id);
      if (!prev) return <div className="goal-plus" key={t.id}>+ {t.name} · {t.done ? '已完成' : '未完成'}</div>;
      const timingChanged = prev.plan !== t.plan || prev.planEnd !== t.planEnd || prev.missingTime !== t.missingTime;
      const expectationChanged = !sameExpectation(prev, t);
      const noteChanged = (prev.note ?? '') !== (t.note ?? '');
      const prevCollabIds = new Set((prev.collabNotes ?? []).map(n => n.id));
      const addedCollabNotes = (t.collabNotes ?? []).filter(n => !prevCollabIds.has(n.id));
      const repeatChanged = (prev.repeat ?? 'none') !== (t.repeat ?? 'none');
      const remindChanged = JSON.stringify(reminderMinutes(prev.remind)) !== JSON.stringify(reminderMinutes(t.remind));
      const orderedChanged = !!prev.ordered !== !!t.ordered;
      const backlogChanged = !!prev.backlog !== !!t.backlog;
      const when = (row: FocusTask) => row.missingTime ? '待补时间' : typeof row.plan === 'number'
        ? stamp(row.plan) + ' – ' + stamp(row.planEnd ?? row.plan) : '无时间';
      if (
        !timingChanged &&
        prev.name === t.name &&
        prev.done === t.done &&
        !expectationChanged &&
        !noteChanged &&
        !addedCollabNotes.length &&
        !repeatChanged &&
        !remindChanged &&
        !orderedChanged &&
        !backlogChanged
      ) return null;
      return <div key={t.id}>
        {timingChanged && <div>{t.name} · {when(prev)} → {when(t)}</div>}
        {prev.name !== t.name && <TextDiff before={prev.name} after={t.name} />}
        {prev.done !== t.done && <div>{t.name} · {t.done ? '未完成 → 已完成' : '已完成 → 未完成'}</div>}
        {expectationChanged && <div>预期设置已更新 · {expectationSummary(t)}</div>}
        {noteChanged && <div className="goal-meta-diff">备注：{prev.note || '无'} → {t.note || '无'}</div>}
        {addedCollabNotes.map(note => (
          <div key={note.id} className="goal-meta-diff">协作备注（{resolveActorLabel(note.actor, note.actorId)}）：{note.text}</div>
        ))}
        {repeatChanged && <div className="goal-meta-diff">重复：{formatRepeat(prev)} → {formatRepeat(t)}</div>}
        {remindChanged && <div className="goal-meta-diff">提醒：{formatRemind(prev)} → {formatRemind(t)}</div>}
        {orderedChanged && <div className="goal-meta-diff">步骤顺序：{prev.ordered ? '有序' : '无序'} → {t.ordered ? '有序' : '无序'}</div>}
        {backlogChanged && <div className="goal-meta-diff">状态：{prev.backlog ? '待安排' : '已生效'} → {t.backlog ? '待安排' : '已生效'}</div>}
      </div>;
    })}
  </div>;
}

function GoalHistory({ goal, state, dispatch, liveGoalTotals, activeRoundGoalIds }: {
  goal: Goal;
  state: GoalState;
  dispatch: GoalDispatch;
  liveGoalTotals?: Map<string, number>;
  activeRoundGoalIds?: Set<string>;
}) {
  const [preview, setPreview] = useState<number>();
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showAllRounds, setShowAllRounds] = useState(false);
  const current = latest(goal).items;
  const next = preview !== undefined ? rollbackItems(goal, preview, full) : [];
  const changed = JSON.stringify(next) !== JSON.stringify(current);
  const totalSeconds = liveGoalTotals?.get(goal.id) ?? state.totals?.get(goal.id) ?? 0;
  const isLive = Boolean(activeRoundGoalIds?.has(goal.id));
  const rounds = goalRoundsForTask(state, goal.id);
  const visibleRounds = showAllRounds ? rounds : rounds.slice(0, 6);
  if (preview !== undefined) return <>
    <h3>恢复到 v{preview + 1}</h3>
    <div className="goal-buttons">
      {[false, true].map(value => <button type="button" key={String(value)}
        className={'btn btn-sm ' + (full === value ? 'btn-primary' : '')}
        disabled={busy}
        aria-pressed={full === value} onClick={() => setFull(value)} data-tool="command">
        {value ? '完整恢复' : '仅恢复文字'}
      </button>)}
    </div>
    <p>{full ? '同时恢复完成状态和微步骤，已有目标保留当前预期。' : '保留当前的完成状态和微步骤。'}历史版本和专注时长会保留。</p>
    {changed ? <ItemDiff before={current} after={next} /> : <p>所选内容与当前版本相同。</p>}
    <p>恢复会生成新版本。助手只能基于新版本继续修改，旧消息不会覆盖恢复结果。</p>
    <div className="goal-buttons">
      <button className="btn" disabled={busy} onClick={() => setPreview(undefined)} data-tool="command">返回历史</button>
      <button className="btn btn-primary" disabled={busy || !changed} onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          if (await dispatch({ type: 'rollback', id: goal.id, expected: goal.revision??goal.versions.length, version: preview, full })) {
            setPreview(undefined);
          }
        } finally {
          setBusy(false);
        }
      }} data-tool="command">{busy ? '恢复中…' : '确认恢复'}</button>
    </div>
  </>;
  return <>
    <h3>{current[0].name}</h3>
    <p>当前版本 v{goal.revision ?? goal.versions.length}</p>
    <section className="goal-focus-history" aria-label="专注投入明细">
      <div className="goal-heading">
        <strong><Clock3 size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />专注投入</strong>
        <span className={isLive ? 'chip chip-emerald' : 'chip'}>
          {totalSeconds > 0 ? formatFocusVerbose(totalSeconds) : '暂无投入'}
          {isLive ? ' · 专注中' : ''}
        </span>
      </div>
      {rounds.length > 0 ? (
        <>
          <div className="goal-focus-rounds">
            {visibleRounds.map((r) => (
              <div className="goal-focus-round-row" key={r.id}>
                <span>
                  {stamp(r.at)}
                  {r.inProgress && <em className="goal-focus-live-tag">进行中</em>}
                </span>
                <strong className="mono">
                  {formatFocusVerbose(r.goalSeconds)}
                  {r.roundSeconds > r.goalSeconds ? ` / 本轮 ${formatFocusVerbose(r.roundSeconds)}` : ''}
                </strong>
                {r.note && <small className="goal-focus-round-note">{r.note}</small>}
              </div>
            ))}
          </div>
          {rounds.length > 6 && (
            <button type="button" className="btn btn-sm" onClick={() => setShowAllRounds((v) => !v)} data-tool="command">
              {showAllRounds ? '收起轮次' : `展开其余 ${rounds.length - 6} 轮`}
            </button>
          )}
        </>
      ) : (
        <small>开始专注此目标后，这里会实时累计投入时长并保留最近 2000 轮明细。</small>
      )}
    </section>
    {goal.versions.map((v, i) => <article className="goal-entry" key={i}>
      <div className="goal-heading"><strong>v{i + 1} · {v.label}</strong>
        {i === goal.versions.length - 1 ? <span className="chip chip-emerald">当前</span> :
          v.items.length > 0 && <button className="btn btn-sm" onClick={() => { setFull(false); setPreview(i); }} data-tool="command">
            <RotateCcw size={13} /> 恢复此版本
          </button>}
      </div>
      <small>{v.submittedAt !== undefined && '助手 '}{resolveActorLabel(v.actor, v.actorId)} · {stamp(v.at)}{v.submittedAt !== undefined && v.at - v.submittedAt > 60000 ? ' · 提交于 ' + stamp(v.submittedAt) : ''}</small>
      {v.rejectedName ? <p>未应用「{v.rejectedName}」</p> :
        <ItemDiff before={goal.versions[i - 1]?.items ?? []} after={v.items} />}
    </article>).reverse()}
  </>;
}

function PendingChange({ event, state, dispatch, disabled = false }: {
  event: GoalEvent;
  state: GoalState;
  dispatch: GoalDispatch;
  disabled?: boolean;
}) {
  const [busyAction, setBusyAction] = useState<'accept' | 'reject' | null>(null);
  const goal = containingGoal(state,event.goalId);
  const task = goal ? latest(goal).items.find(t=>t.id===event.goalId) : undefined;
  const before = task?.name;
  const expectationChange = event.action === 'set_goal_expectation';
  const count = state.pending.filter(p => p.goalId === event.goalId).length - 1;
  const decide = async (accept: boolean) => {
    if (busyAction || disabled) return;
    setBusyAction(accept ? 'accept' : 'reject');
    try {
      await dispatch({ type: 'decide', event, accept, expected: goal?.revision??goal?.versions.length ?? 0 });
    } finally {
      setBusyAction(null);
    }
  };
  return <article className="goal-entry">
    <strong>{goal ? (expectationChange ? '修改预期设置' : '修改目标') : (expectationChange ? '预期设置更新' : '新增目标')} · 助手 {event.actor}</strong>
    <small>{stamp(event.at)} 提交{goal?.protected && ' · 已保护'}</small>
    {expectationChange ? (
      <div>
        {before && <p><strong>{before}</strong></p>}
        <div>预期设置已更新 · {expectationSummary({ expectedApps: event.expectedApps, expectedDomains: event.expectedDomains })}</div>
      </div>
    ) : event.rows ? <>
      <p>接受后按建议安排，未设时间或上级尚未生效的目标留在「待安排」。</p>
      <ol style={{overflowWrap:'anywhere'}}>
        {event.rows.map((row,i) => <li key={i}>
          {row.parent !== undefined && <small>第 {row.parent+1} 项的子任务 · </small>}
          <strong>{row.name}</strong>{row.ordered && ' · 有序'}
          <div>{row.plan ? stamp(row.plan) : '未定'}
            {row.planEnd && row.planEnd !== row.plan ? ' 至 ' + stamp(row.planEnd) : ''}
            {row.repeat && ' · ' + periods[row.repeat]}
            {!!row.remind?.length && ' · 提醒 ' + row.remind.map(alarmLabel).join('、')}
          </div>
          {row.note && <p style={{whiteSpace:'pre-wrap'}}>{row.note}</p>}
        </li>)}
      </ol>
    </> : before ? <TextDiff before={before} after={event.name} /> : <div className="goal-plus">+ {event.name}</div>}
    {!!count && <p>还有 {count} 次后续修改{!goal && '，拒绝新增将一并忽略'}。</p>}
    <div className="goal-buttons">
      <button className="btn btn-primary btn-sm" disabled={!!busyAction || disabled} onClick={() => void decide(true)} data-tool="command">
        <Check size={14} /> {busyAction === 'accept' ? '处理中…' : '接受'}
      </button>
      <button className="btn btn-sm" disabled={!!busyAction || disabled} onClick={() => void decide(false)} data-tool="command">
        {busyAction === 'reject' ? '处理中…' : '拒绝'}
      </button>
    </div>
  </article>;
}

function Trash({ state, dispatch }: { state: GoalState; dispatch: GoalDispatch }) {
  const [confirm, setConfirm] = useState('');
  const [busyId, setBusyId] = useState('');
  if (!state.trash.length) return <p>暂无已删除的目标。</p>;
  const run = async (id: string, type: 'restore' | 'purge') => {
    if (busyId) return;
    setBusyId(id);
    try {
      await dispatch({ type, id });
      if (type === 'purge') setConfirm('');
    } finally {
      setBusyId('');
    }
  };
  return <>
    <p>保留 30 天。恢复目标会同时恢复其微步骤、完成状态和历史。</p>
    {state.trash.map(({ task, root, at }) => {
      const parentRemoved = root !== task.id && state.trash.some(item => item.task.id === root);
      const isBusy = busyId === task.id;
      return <article className="goal-entry" key={task.id}>
        <strong>{task.name}</strong>
        <small>{stamp(at + retentionMs)} 自动清除{parentRemoved && ' · 请先恢复所属目标'}</small>
        {confirm === task.id && <p>彻底删除后将无法找回该项及其历史。</p>}
        <div className="goal-buttons">
          {confirm === task.id ? <>
            <button className="btn btn-sm" disabled={isBusy} onClick={() => setConfirm('')} data-tool="command">取消</button>
            <button className="btn btn-sm goal-danger" disabled={isBusy} onClick={() => void run(task.id, 'purge')} data-tool="command">
              {isBusy ? '删除中…' : '确认彻底删除'}
            </button>
          </> : <>
            <button className="btn btn-sm" disabled={parentRemoved || isBusy} onClick={() => void run(task.id, 'restore')} data-tool="command">
              <RotateCcw size={13} /> {isBusy ? '恢复中…' : '恢复'}
            </button>
            <button className="btn btn-sm goal-danger" disabled={isBusy} onClick={() => setConfirm(task.id)} data-tool="command"><Trash2 size={13} /> 彻底删除</button>
          </>}
        </div>
      </article>;
    })}
  </>;
}

export function GoalChanges({ goals, panel, show, liveGoalTotals, activeRoundGoalIds }: {
  goals: Pick<ReturnType<typeof useGoals>, 'state' | 'dispatch' | 'error'>;
  panel?: GoalPanel;
  show: Show;
  liveGoalTotals?: Map<string, number>;
  activeRoundGoalIds?: Set<string>;
}) {
  const { state, dispatch, error } = goals;
  const [busyAll, setBusyAll] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const goal = state && panel?.kind === 'history' ? state.goals.find(g => g.id === panel.id) : undefined;
  const close = () => {
    if (goal) void dispatch({ type: 'read', id: goal.id });
    show(undefined);
  };
  const backdrop = useDialogBackdrop(close);
  const opened = !!panel && !!state;
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (opened && !el.open) showDialog(el);
    else if (!opened && el.open) closeDialog(el);
  }, [opened]);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return () => {
      closeDialog(el);
    };
  }, []);
  useEffect(() => {
    if (dialog.current) dialog.current.scrollTop = 0;
  }, [panel]);
  if (!state) return <p role="status">{error || '正在读取今日小目标…'}</p>;
  const unread = unreadGoals(state);
  const conflicts = state.offlineConflicts ?? [];
  const pending = state.pending.filter((e, i) => state.pending.findIndex(p => p.goalId === e.goalId) === i);
  const warning = error && <p className="goal-danger" role="alert">{error}</p>;
  return <>
    {warning}
    {!!(state.pending.length || unread.length || conflicts.length) && <div className="goal-banner" role="status">
      <Inbox size={16} />
      <span>{[
        unread.length ? unread.length + ' 个目标已更新' : '',
        conflicts.length ? conflicts.length + ' 项离线冲突' : '',
        state.pending.length ? state.pending.length + ' 项待确认' : '',
      ].filter(Boolean).join(' · ')}</span>
      <button className="btn btn-sm" onClick={() => show({ kind: 'changes' })} data-tool="command">查看变动</button>
      {!!unread.length && !conflicts.length && <button aria-label="忽略已接收的变动提示" onClick={() => void dispatch({ type: 'read' })} data-tool="command"><X size={15} /></button>}
    </div>}
    {panel && <dialog className="goal-dialog" ref={dialog} aria-labelledby="goal-title"
      {...backdrop} onCancel={e => { e.preventDefault(); close(); }} onKeyDown={e => e.stopPropagation()}>
      <header className="goal-heading">
        {panel.kind === 'history' && panel.back && <button aria-label="返回变动" onClick={() => {
          void dispatch({ type: 'read', id: panel.id }); show({ kind: 'changes' });
        }} data-tool="command"><ArrowLeft size={17} /></button>}
        <h2 id="goal-title">{panel.kind === 'trash' ? '已删除' : panel.kind === 'history' ? '目标历史' : '目标变动'}</h2>
        <button aria-label="关闭" onClick={close} data-tool="command"><X size={18} /></button>
      </header>
      {warning}
      {panel.kind === 'trash' && <Trash state={state} dispatch={dispatch} />}
      {goal && latest(goal).items.length > 0 &&
        <GoalHistory
          key={goal.id + ':' + (goal.revision??goal.versions.length)}
          goal={goal}
          state={state}
          dispatch={dispatch}
          liveGoalTotals={liveGoalTotals}
          activeRoundGoalIds={activeRoundGoalIds}
        />}
      {panel.kind === 'changes' && <>
        {!!pending.length && (
          <div className="goal-heading">
            <h3>待确认 · {state.pending.length}</h3>
            {pending.length > 1 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAll}
                onClick={async () => {
                  if (busyAll) return;
                  setBusyAll(true);
                  try {
                    for (const event of pending) {
                      const targetGoal = containingGoal(state, event.goalId);
                      const ok = await dispatch({
                        type: 'decide',
                        event,
                        accept: true,
                        expected: targetGoal?.revision ?? targetGoal?.versions.length ?? 0,
                      });
                      if (!ok) break;
                    }
                  } finally {
                    setBusyAll(false);
                  }
                }} data-tool="command"
              >
                <Check size={13} /> {busyAll ? '处理中…' : '全部接受'}
              </button>
            )}
          </div>
        )}
        {pending.map(event => <PendingChange key={event.goalId + event.seq} {...{ event, state, dispatch }} disabled={busyAll} />)}
        {!!conflicts.length && (
          <>
            <div className="goal-heading">
              <h3><AlertTriangle size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />离线冲突 · {conflicts.length}</h3>
              {conflicts.length > 1 && (
                <button className="btn btn-sm" onClick={() => void dispatch({ type: 'dismissConflict' })} data-tool="command">全部清除</button>
              )}
            </div>
            {conflicts.map(item => (
              <article className="goal-entry" key={item.id}>
                <div className="goal-heading">
                  <strong>{item.goalName || item.goalId}</strong>
                  <button className="btn btn-sm" onClick={() => void dispatch({ type: 'dismissConflict', id: item.id })} data-tool="command">知道了</button>
                </div>
                <small>助手 {resolveActorLabel(item.actor, item.actorId)} · {stamp(item.at)}{item.queuedAt ? ' · 离线提交于 ' + stamp(item.queuedAt) : ''}</small>
                <p>{item.summary}</p>
                {item.collabNote && <p className="goal-meta-diff">已保留协作备注：{item.collabNote}</p>}
              </article>
            ))}
          </>
        )}
        {!!unread.length && <div className="goal-heading"><h3>已接收</h3>
          <button className="btn btn-sm" onClick={() => void dispatch({ type: 'read' })} data-tool="command">全部已读</button></div>}
        {unread.map(g => <article className="goal-entry" key={g.id}>
          <div className="goal-heading">
            <strong>{latest(g).items[0].name}</strong>
            <button className="btn btn-sm" onClick={() => show({ kind: 'history', id: g.id, back: true })} data-tool="command">
              <History size={13} /> 查看历史
            </button>
          </div>
          {g.versions.map((v, i) => v.unread && <div key={i}>
            <small>助手 {resolveActorLabel(v.actor, v.actorId)} · {stamp(v.at)} · {v.label}</small>
            <ItemDiff before={g.versions[i - 1]?.items ?? []} after={v.items} />
          </div>)}
        </article>)}
        {!pending.length && !unread.length && !conflicts.length && <p>所有变动都已处理。</p>}
      </>}
    </dialog>}
  </>;
}
