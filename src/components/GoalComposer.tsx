import { CalendarDays, Plus } from 'lucide-react';
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { useGoals } from '../engine/useGoals';
import { tourLive } from '../engine/tourLive';
import {
  AttachmentPreviewContext,
  uploadGoalAttachmentFiles,
  useLibrary,
  type UploadGoalAttachmentInput,
} from './GoalAttachments';
import { GoalLines, useGoalLines } from './GoalLines';
import {
  InlineAttachmentEditor, cachedFiles, composerKey,
  normalizeExtractedPlainText,
  resolveGoalTitleFromDraft,
  type InlineAttachmentEditorHandle,
  type StagedAttachmentItem,
} from './InlineAttachmentEditor';

type Destination = 'today' | 'waiting';

function formatHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseHHMM(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function nextQuarterWindow(now = new Date()): { from: string; until: string } {
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = Math.min(23 * 60 + 30, Math.ceil((cur + 1) / 15) * 15);
  const end = Math.min(23 * 60 + 59, start + 30);
  return { from: formatHHMM(start), until: formatHHMM(end) };
}

export function GoalComposer({ onAddTask, goals, onSaved, laterView, waitingView = false, onNotify }: {
  laterView: boolean;
  waitingView?: boolean;
  onAddTask: (name: string, plan: 'none' | number, end?: number, plannedDay?: string) => Promise<boolean>;
  goals: ReturnType<typeof useGoals>;
  onSaved: (destination: Destination | 'later') => void;
  onNotify?: (tone: 'emerald' | 'slate' | 'crimson', title: string, detail?: string) => void;
}) {
  const api = useLibrary();
  const simulated = useContext(AttachmentPreviewContext);
  const { today, tomorrow } = goals.calendar;
  const { read, subscribe, update } = goals.composer;
  const { name, timed, date, from, until, busy, warning, split } = useSyncExternalStore(subscribe, read, read);
  const draftKey = composerKey(goals.composer, 'new');
  const [stagedAttachments, setStagedAttachments] = useState<StagedAttachmentItem[]>(() => cachedFiles(draftKey, name));
  const lines = useGoalLines(name, split, value => update({ split: value }));
  const setWarning = (nextWarning: string) => update({ warning: nextWarning });
  const mounted = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const editorRef = useRef<InlineAttachmentEditorHandle>(null);
  const goalsStateRef = useRef(goals.state);
  goalsStateRef.current = goals.state;

  const pendingImportRef = useRef<{
    token: string;
    resolve: (goalId: string | undefined) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  useEffect(() => {
    const pending = pendingImportRef.current;
    if (!pending) return;
    const undo = goals.state?.captureUndo;
    if (undo && undo.token === pending.token) {
      clearTimeout(pending.timer);
      pendingImportRef.current = null;
      pending.resolve(undo.rows[0]?.id);
    }
  }, [goals.state?.captureUndo]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = tourLive.subscribe(next => {
      if (next === 'goals-demo') {
        if (!read().name && !read().busy) update({ timed: false, date: 'today', name: '整理本周项目复盘' });
        onSaved('today');
      }
    });
    return () => {
      mounted.current = false;
      if (pendingImportRef.current) {
        clearTimeout(pendingImportRef.current.timer);
        pendingImportRef.current.resolve(undefined);
        pendingImportRef.current = null;
      }
      unsubscribe();
    };
  }, [onSaved, read, update]);

  useEffect(() => {
    const form = formRef.current;
    if ((lines.multiline || timed) && form?.contains(document.activeElement)) {
      form.scrollIntoView({ block: 'nearest' });
    }
  }, [lines.multiline, timed]);

  const fallback = waitingView ? 'waiting' : laterView ? 'tomorrow' : 'today';
  const target = date || fallback;
  const day = target === 'tomorrow' ? tomorrow : target === 'today' || target === 'waiting' ? today : target;
  const defaultWaiting = target === 'waiting' && !timed;
  const previousView = useRef(fallback);
  useEffect(() => {
    if (previousView.current !== fallback && !name && !timed && stagedAttachments.length === 0 &&
        !(fallback === 'tomorrow' && date > today && date.includes('-'))) {
      update({ date: '' });
    }
    previousView.current = fallback;
  }, [fallback, name, timed, stagedAttachments.length, date, today, update]);

  const hasText = !!name.trim();
  const hasAttachments = stagedAttachments.length > 0;
  const valid = (hasText || hasAttachments) && !lines.error && (!timed || (!!from && until > from));

  function beginWaitForImportGoalId(token: string): {
    promise: Promise<string | undefined>;
    cancel: () => void;
  } {
    if (pendingImportRef.current) {
      clearTimeout(pendingImportRef.current.timer);
      pendingImportRef.current.resolve(undefined);
      pendingImportRef.current = null;
    }
    let resolveFn!: (goalId: string | undefined) => void;
    const promise = new Promise<string | undefined>(resolve => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      if (pendingImportRef.current?.token === token) {
        const undo = goalsStateRef.current?.captureUndo;
        const id = undo?.token === token ? undo.rows[0]?.id : undefined;
        pendingImportRef.current = null;
        resolveFn(id);
      }
    }, 1500);
    pendingImportRef.current = { token, resolve: resolveFn, timer };
    return {
      promise,
      cancel: () => {
        if (pendingImportRef.current?.token === token) {
          clearTimeout(pendingImportRef.current.timer);
          pendingImportRef.current = null;
          resolveFn(undefined);
        }
      },
    };
  }

  async function save(destination: Destination) {
    if (busy || !valid) return;
    const effectiveText = hasText
      ? normalizeExtractedPlainText(name)
      : resolveGoalTitleFromDraft(name, stagedAttachments);
    if (!effectiveText) return;

    const attachmentsToUpload = [...stagedAttachments];
    update({ busy: true, warning: '' });
    try {
      const plan = timed ? +new Date(day + 'T' + from) : undefined;
      const planEnd = timed ? +new Date(day + 'T' + until) : undefined;
      const plannedDay = !timed && destination === 'today' ? day : undefined;
      const useImport = lines.long || lines.multiple || destination === 'waiting';

      let createdGoalId: string | undefined;
      if (useImport) {
        const importToken = crypto.randomUUID();
        const waiter = attachmentsToUpload.length > 0 ? beginWaitForImportGoalId(importToken) : undefined;
        const ok = await goals.dispatch({
          type: 'tree',
          op: 'import',
          text: effectiveText,
          destination,
          token: importToken,
          single: !lines.multiple,
          plannedDay,
          plan,
          planEnd,
        });
        if (!ok) {
          waiter?.cancel();
          setWarning('未能保存，内容已保留。请检查后重试。');
          return;
        }
        if (waiter) {
          const immediate = goalsStateRef.current?.captureUndo;
          if (immediate?.token === importToken) {
            waiter.cancel();
            createdGoalId = immediate.rows[0]?.id;
          } else {
            createdGoalId = await waiter.promise;
          }
        }
      } else if (attachmentsToUpload.length > 0) {
        const id = crypto.randomUUID();
        const ok = await goals.dispatch({
          type: 'add',
          id,
          name: effectiveText.trim(),
          plan: plan ?? 'none',
          planEnd,
          plannedDay,
        });
        if (!ok) {
          setWarning('未能保存，内容已保留。请检查后重试。');
          return;
        }
        createdGoalId = id;
      } else {
        const ok = await onAddTask(effectiveText.trim(), plan ?? 'none', planEnd, plannedDay);
        if (!ok) {
          setWarning('未能保存，内容已保留。请检查后重试。');
          return;
        }
      }

      let uploadWarning = '';
      if (attachmentsToUpload.length > 0) {
        if (!api?.goalAttachments || !createdGoalId) {
          uploadWarning = '目标已创建，但当前环境无法上传附件，请在桌面端目标附件面板中添加。';
        } else {
          const inputs: UploadGoalAttachmentInput[] = attachmentsToUpload.map(item =>
            item.nativeClipboard
              ? { nativeClipboard: true, name: item.name, source: 'paste' }
              : { file: item.file!, source: item.source, name: item.name },
          );
          const result = await uploadGoalAttachmentFiles({
            api,
            goalId: createdGoalId,
            files: inputs,
            simulated: Boolean(simulated),
            notify: true,
          });
          if (result.failed.length > 0) {
            const detail = result.failed.map(f => `${f.name}（${f.error}）`).join('；');
            uploadWarning = result.uploaded.length > 0
              ? `目标已创建，已上传 ${result.uploaded.length} 项附件，以下失败（可在目标附件面板重试）：${detail}`
              : `目标已创建，但附件上传失败（可在目标附件面板重试）：${detail}`;
          }
        }
      }

      update({
        name: '',
        timed: false,
        date: day > today ? day : '',
        from: '',
        until: '',
        split: undefined,
        ...(uploadWarning ? { warning: uploadWarning } : {}),
      });
      setStagedAttachments([]);
      if (uploadWarning) {
        onNotify?.('crimson', '目标已创建，附件上传存在失败', uploadWarning);
      }
      if (!mounted.current) return;
      onSaved(destination === 'today' && day > today ? 'later' : destination);
      editorRef.current?.focus();
    } catch {
      setWarning('未能保存，内容已保留。请重试。');
    } finally {
      update({ busy: false });
    }
  }

  return <div className="today-goals">
    <form ref={formRef} className="task-add-row" data-tour="goals-input" onSubmit={event => {
      event.preventDefault();
      void save(defaultWaiting ? 'waiting' : 'today');
    }}>
      <InlineAttachmentEditor
        ref={editorRef}
        scope={goals.composer}
        draftKey={draftKey}
        variant="composer"
        submitMode="enter"
        maxLength={64000}
        ariaLabel="新增今日小目标"
        placeholder="写下目标 · 回车添加，Shift+回车换行，可粘贴或拖入附件"
        value={name}
        disabled={busy}
        dataTool="draft"
        stagedAttachments={stagedAttachments}
        onStagedAttachmentsChange={next => {
          setStagedAttachments(next);
          if (warning) setWarning('');
        }}
        onChange={value => {
          update({
            name: value,
            warning: '',
            date: value || timed ? target : '',
            split: value.trim().includes('\n') ? split : undefined,
          });
        }}
        onSubmit={() => {
          formRef.current?.requestSubmit();
        }}
        onError={msg => setWarning(msg)}
      />
      <GoalLines lines={lines} busy={busy}/>
      {lines.multiple && hasAttachments && (
        <div className="iae-multi-hint">附件将归入首个目标</div>
      )}
      <div className="goal-days">
        <button type="button" disabled={busy} aria-pressed={!defaultWaiting && day === today} onClick={() => update({ date: 'today' })} data-tool="command">今天</button>
        <button type="button" disabled={busy} aria-pressed={day === tomorrow} onClick={() => update({ date: 'tomorrow' })} data-tool="command">明天</button>
        <label className="goal-day-picker" data-selected={day !== today && day !== tomorrow} title={day !== today && day !== tomorrow ? day : '选择其他日期'}>
          <CalendarDays size={14}/>{day === today || day === tomorrow ? '选日期' : day.slice(5).replace('-', '/')}
          <input type="date" aria-label="目标日期" disabled={busy} value={day}
            onChange={event => update({ date: event.target.value || fallback })} data-tool="settings" />
        </label>
        <button type="button" disabled={busy} aria-pressed={timed} onClick={() => {
          const next = !timed;
          if (next && !from && !until) {
            const win = nextQuarterWindow();
            update({ from: win.from });
            update({ until: win.until });
          }
          update({ timed: next, date: target });
        }} data-tool="command">
          {timed ? '取消时段' : '安排时间'}
        </button>
      </div>
      <div className="goal-capture-actions">
        <button type="submit" className="btn btn-primary" data-tour="goal-submit-btn" disabled={busy || !valid} data-tool="command">
          <Plus size={15}/>
          {busy ? '正在添加…' : defaultWaiting ? '加入待安排' : day === today ? '添加到今日' : day === tomorrow ? '添加到明天' : '按日期添加'}
          <kbd className="goal-kbd" aria-hidden="true">Enter</kbd>
        </button>
      </div>
      {timed && <div className="goal-time-range">
        <input type="time" aria-label="开始时间" required disabled={busy} value={from} onChange={e => {
          const nextFrom = e.target.value;
          update({ from: nextFrom });
          const startMin = parseHHMM(nextFrom);
          if (startMin !== null && (!until || nextFrom >= until)) {
            update({ until: formatHHMM(Math.min(23 * 60 + 59, startMin + 30)) });
          }
        }} data-tool="settings"/>
        <span>至</span>
        <input type="time" aria-label="结束时间" required disabled={busy} value={until} onChange={e => update({ until: e.target.value })} data-tool="settings"/>
        {from && until && until <= from && <small role="alert">结束时间须晚于开始时间</small>}
      </div>}
    </form>
    {warning && <small role="alert">{warning}</small>}
  </div>;
}
