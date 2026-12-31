import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Check, GripVertical, NotebookPen, Pencil, Plus, X } from 'lucide-react';
import { inTour } from '../engine/tourFrame';
import { copyGoalText } from '../engine/goalClipboard';
import { branchEnd, memoRows, memoText, moveMemo, type Placement } from '../engine/focusMemo';
import type { useGoals } from '../engine/useGoals';
import './focusMemo.css';

const key = 'vigil.focusMemo.v2';
function load() {
  if (inTour) return '';
  try { return sessionStorage.getItem(key) ?? ''; }
  catch { return ''; }
}

export function useFocusMemo(active: boolean, goals: ReturnType<typeof useGoals>) {
  const [text, setText] = useState(load);
  const [mode, setMode] = useState<'idle' | 'record' | 'review' | 'sort'>('idle');
  const [feedback, setFeedback] = useState('');
  const [saved, setSaved] = useState(true);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const previous = useRef(active);
  const drag = useRef<number | null>(null);
  const landing = useRef<HTMLElement | null>(null);
  function clearLanding() {
    if (landing.current) delete landing.current.dataset.landing;
    landing.current = null;
  }
  useEffect(() => () => { drag.current = null; clearLanding(); }, [mode]);
  const rows = useMemo(() => memoRows(text), [text]);
  const panel = mode === 'review' || mode === 'sort';

  useEffect(() => {
    if (previous.current && !active && text.trim()) {
      setFeedback('');
      setMode('review');
    } else if (!previous.current && active && panel) setMode('idle');
    previous.current = active;
  }, [active, text, panel]);

  function update(value: string) {
    if (value.length > 64000 || memoRows(value).length > 300) {
      setFeedback('最多暂存 300 条、共 64000 字，请先整理部分条目');
      return false;
    }
    setText(value);
    setFeedback('');
    if (!inTour) {
      try {
        sessionStorage.setItem(key, value);
        setSaved(true);
      } catch { setSaved(false); }
    }
    return true;
  }

  async function write(index?: number, parentId?: string) {
    if (saving.current || !rows.length) return;
    const start = index ?? 0;
    const end = index === undefined ? rows.length : branchEnd(rows, start);
    const branch = rows.slice(start, end).map(row => ({ ...row, depth: row.depth - rows[start].depth }));
    if (branch.some(row => row.name.length > 2000) || memoText(branch, true).length > 64000) {
      setFeedback('每条限 2000 字，请缩短内容或分批拖入目标');
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      const ok = await goals.dispatch({ type: 'tree', op: 'import', destination: 'today',
        text: memoText(branch, true), parentId });
      if (!ok) {
        setFeedback('写入失败，备忘已保留，请检查目标和容量后重试');
        return;
      }
      const rest = [...rows.slice(0, start), ...rows.slice(end)];
      update(memoText(rest));
      if (!rest.length) setMode('idle');
      else setFeedback('已写入 ' + branch.length + ' 条');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function goalDrop(event: DragEvent<HTMLElement>) {
    if (drag.current === null || busy) return;
    const item = (event.target as Element).closest<HTMLElement>('.gt-item');
    const target = item?.closest<HTMLElement>('[data-node]');
    const parent = target?.dataset.node;
    clearLanding();
    if (target && event.type === 'dragover') {
      landing.current = target;
      target.dataset.landing = 'inside';
    }
    if (!parent) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (event.type === 'drop') {
      const index = drag.current;
      drag.current = null;
      void write(index, parent);
    }
  }

  return { text, rows, mode, setMode, panel, feedback, setFeedback, saved, update, busy, write, drag, goalDrop, clearLanding,
    open: () => { setFeedback(''); setMode(!active && rows.length ? 'review' : 'record'); } };
}

export type MemoController = ReturnType<typeof useFocusMemo>;

export function MemoRecorder({ memo }: { memo: MemoController }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    if (!node.open) node.showModal();
    input.current?.focus();
    input.current?.setSelectionRange(input.current.value.length, input.current.value.length);
    return () => node.close();
  }, []);
  return (
    <dialog className="focus-memo" ref={dialog} aria-label="专注备忘"
      onCancel={event => { event.preventDefault(); memo.setMode('idle'); }}>
      <header><strong>专注备忘</strong>
        <button data-tool="command" type="button" onClick={() => memo.setMode('idle')} aria-label="关闭备忘"><X size={16}/></button>
      </header>
      <textarea ref={input} data-tool="protected" aria-label="灵感记录" placeholder="随手记下想法，回车换一条"
        value={memo.text} onChange={event => memo.update(event.target.value)} />
      <small role="status">{!memo.saved ? '暂存失败，关窗前请手动保存' : memo.feedback || '当前窗口自动暂存 · Esc 返回'}</small>
    </dialog>
  );
}

function placement(event: DragEvent<HTMLElement>): Placement {
  const rect = event.currentTarget.getBoundingClientRect();
  const y = (event.clientY - rect.top) / rect.height;
  return y < .25 ? 'before' : y > .75 ? 'after' : 'inside';
}

export function MemoPanel({ memo, leaveZen }: { memo: MemoController; leaveZen: () => void }) {
  const { rows, mode, busy, drag, setFeedback } = memo;
  const sorting = mode === 'sort';
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<number>();
  const [hover, setHover] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const blocked = busy || !!draft.trim() || editing !== undefined;
  function save() {
    if (!draft.trim() || busy) return;
    const next = [...rows];
    if (editing === undefined) next.push({ name: draft.trim(), depth: 0 });
    else next[editing] = { ...next[editing], name: draft.trim() };
    if (memo.update(memoText(next))) {
      setDraft('');
      setEditing(undefined);
      input.current?.focus();
    }
  }
  const [copied, setCopied] = useState<{ index: number; text: string }>();
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(undefined), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy(index: number, value: string) {
    setFeedback('');
    setCopied(undefined);
    try {
      await copyGoalText(value);
      setCopied({ index, text: value });
    } catch { setFeedback('复制失败，请选中文字手动复制'); }
  }
  return (
    <section className="memo-panel card" aria-label="临时备忘">
      <header><NotebookPen size={18}/><strong>{sorting ? '整理备忘' : '专注备忘'}</strong>
        <small>{rows.length} 条</small>
        <button data-tool="command" disabled={blocked} onClick={() => { leaveZen(); memo.setMode('idle'); }}>
          {sorting ? '完成整理' : '稍后处理'}
        </button>
      </header>
      <small>{sorting ? '拖到条目中间成为子项，上下边缘可排序。拖到目标上可直接写入。' : '点击文字复制，未处理的备忘会留在当前窗口。'}</small>
      <div className="memo-list">
        {rows.map((row, i) => (
          <div className="memo-row" data-child={row.depth > 0 || undefined} key={i} style={{ marginLeft: Math.min(row.depth * 16, 128) }}
            data-place={hover.startsWith(i + '-') ? hover.split('-')[1] : undefined}
            onDragOver={event => {
              if (drag.current === null) return;
              event.preventDefault();
              setHover(i + '-' + placement(event));
            }}
            onDragLeave={() => setHover('')}
            onDrop={event => {
              if (drag.current === null) return;
              event.preventDefault();
              try { memo.update(memoText(moveMemo(rows, drag.current, i, placement(event)))); }
              catch (error) { setFeedback((error as Error).message); }
              drag.current = null;
              setHover('');
            }}>
            {sorting && <span className="memo-grip" title="拖动条目及子项" draggable={!blocked}
              onDragStart={event => {
                drag.current = i;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('application/x-vigil-memo', String(i));
              }}
              onDragEnd={() => { memo.clearLanding(); drag.current = null; setHover(''); }}><GripVertical size={16}/></span>}
            <button className="memo-name" data-tool="command" title="点击复制" onClick={() => void copy(i, row.name)}>
              {copied?.index === i && copied.text === row.name ? <CopySuccess /> : row.name}
            </button>
            {sorting && <>
              <button data-tool="command" disabled={blocked} aria-label={'编辑 ' + row.name} onClick={() => {
                setEditing(i); setDraft(row.name); input.current?.focus();
              }}><Pencil size={14}/></button>
              <button data-tool="command" disabled={blocked} aria-label={'删除 ' + row.name} title="删除本条，保留子项"
                onClick={() => {
                  const end = branchEnd(rows, i);
                  memo.update(memoText(rows.flatMap((r, n) => n === i ? [] :
                    [{ ...r, depth: r.depth - Number(n > i && n < end) }])));
                }}><X size={15}/></button>
            </>}
          </div>
        ))}
      </div>
      {sorting && <div className="memo-entry">
        <input ref={input} data-tool="protected" disabled={busy} maxLength={2000} aria-label="备忘内容"
          placeholder="新增备忘，回车保存" value={draft} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') save();
            if (event.key === 'Escape') { setDraft(''); setEditing(undefined); }
          }}/>
        {blocked && !busy && <button data-tool="command" aria-label="取消编辑" onClick={() => { setDraft(''); setEditing(undefined); }}><X size={15}/></button>}
        <button data-tool="command" disabled={busy || !draft.trim()} aria-label="保存备忘" onClick={save}>
          {editing === undefined ? <Plus size={17}/> : <Check size={17}/>}
        </button>
      </div>}
      <footer>
        <small role="status">{!memo.saved ? '暂存失败，关窗前请保存' : memo.feedback}</small>
        <button data-tool="command" className="btn btn-primary" disabled={blocked || !rows.length}
          onClick={() => {
            if (sorting) void memo.write();
            else { leaveZen(); setFeedback(''); memo.setMode('sort'); }
          }}>{sorting ? busy ? '写入中…' : '全部写入今日目标' : '处理备忘'}</button>
      </footer>
    </section>
  );
}
