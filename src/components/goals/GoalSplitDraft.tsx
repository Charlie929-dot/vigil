import { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { GoalLines, useGoalLines } from '../GoalLines';
import { goalNoteLimit } from '../../engine/goalTree';
import { parseTaskTreeDraft, type TaskTreeDraftNode } from '../../engine/taskTree';
import { inTour } from '../../engine/tourFrame';
import type { useGoals } from '../../engine/useGoals';
import type { FocusTask as Task } from '../../types';

type Goals = ReturnType<typeof useGoals>;

// Each target has a separate key, so typing never rewrites the entire goal tree.
export class DraftMap<V> extends Map<string, V> {
  constructor(
    private prefix: string,
    private warn: () => void,
    valid: (data: any) => boolean,
  ) {
    super();
    if (inTour) return;
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const data = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (valid(data)) super.set(key.slice(prefix.length), data);
      }
    } catch {
      warn();
    }
  }
  override set(id: string, value: V) {
    if (!inTour)
      try {
        localStorage.setItem(this.prefix + id, JSON.stringify(value));
      } catch {
        this.warn();
      }
    return super.set(id, value);
  }
  override delete(id: string) {
    if (!inTour)
      try {
        localStorage.removeItem(this.prefix + id);
      } catch {
        this.warn();
      }
    return super.delete(id);
  }
}

export type SplitDraftData = { items: string[]; value: string; ordered: boolean };

export function SplitDraft({
  parent,
  drafts,
  goals,
  close,
  inTaskTree = false,
  onOpenTaskOverview,
}: {
  parent: Task;
  drafts: Map<string, SplitDraftData>;
  goals: Goals;
  close: () => void;
  inTaskTree?: boolean;
  onOpenTaskOverview?: (nodes: TaskTreeDraftNode[], ordered: boolean, onDone: () => void) => void;
}) {
  const [draft, set] = useState<SplitDraftData>(
    () =>
      drafts.get(parent.id) ?? {
        items: [],
        value: inTour ? '打开文档，写下三个关键词' : '',
        ordered: !!parent.ordered,
      },
  );
  const [busy, setBusy] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { items, value, ordered } = draft;
  const lines = useGoalLines(value);
  const count = items.length + (lines.multiple ? lines.rows.length : Number(!!value.trim()));
  const update = (change: Partial<SplitDraftData>) => {
    const next = { ...draft, ...change };
    if (next.items.length || next.value.trim() || next.ordered !== !!parent.ordered)
      drafts.set(parent.id, next);
    else drafts.delete(parent.id);
    set(next);
  };
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [items.length]);
  function add() {
    if (busy || lines.multiple || lines.error || !value.trim() || items.length >= 300) return;
    update({ items: [...items, value], value: '' });
    input.current?.focus();
  }
  async function save() {
    if (busy) return;
    if (inTaskTree && onOpenTaskOverview && count > 0) {
      const nodes: TaskTreeDraftNode[] = [];
      for (const item of items) {
        nodes.push(...parseTaskTreeDraft(item, false));
      }
      if (value.trim()) {
        nodes.push(...parseTaskTreeDraft(value, lines.multiple));
      }
      if (nodes.length > 0) {
        const snapshot = draft;
        close();
        onOpenTaskOverview(nodes, ordered, () => {
          if (drafts.get(parent.id) === snapshot) drafts.delete(parent.id);
        });
        return;
      }
    }
    setBusy(true);
    const ok = lines.multiple ? await goals.dispatch({
      type: 'tree', op: 'import', token: crypto.randomUUID(), parentId: parent.id, ordered, text: value, preceding: items,
    }) : await goals.dispatch({
      type: 'split',
      parentId: parent.id,
      requirePlan: false,
      ordered,
      names: value.trim() ? [...items, value] : items,
    });
    if (ok) {
      if (drafts.get(parent.id) === draft) drafts.delete(parent.id);
      close();
    } else setBusy(false);
  }
  return (
    <div className="gt-form gt-split-form">
      <div className="gt-entry">
        <textarea rows={2}
          ref={input}
          aria-label="子任务名称"
          placeholder={inTaskTree ? '输入子任务 · 支持多行缩进与 [8u] 预设上限，回车确认' : '输入子任务，回车暂存'}
          disabled={busy || items.length >= 300}
          value={value}
          onChange={e => {
            const value = e.target.value;
            setOverflow(value.length > 64000);
            if (value.length <= 64000) update({ value });
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!lines.error && count && (lines.multiple || e.ctrlKey || e.metaKey)) void save();
              else add();
            }
          }} data-tool="draft"
        />
        <button title="暂存子任务" aria-label="暂存子任务" disabled={busy || lines.multiple || !!lines.error || !value.trim()} onClick={add} data-tool="command">
          <Plus size={16} />
        </button>
      </div>
      {overflow && <small role="alert">内容超过 64000 字，请分批输入。</small>}
      <GoalLines lines={lines} busy={busy}/>
      <div ref={list} className="gt-drafts">
        {items.map((name, i) => (
          <div key={i}>
            <small>{ordered ? i + 1 : '•'}</small>
            <input
              aria-label={'暂存项 ' + (i + 1)}
              maxLength={goalNoteLimit}
              value={name}
              disabled={busy}
              onChange={(e) => update({ items: items.map((v, j) => (j === i ? e.target.value : v)) })} data-tool="settings"
            />
            <button
              aria-label={'移除暂存项 ' + (i + 1)}
              disabled={busy}
              onClick={() => update({ items: items.filter((_, j) => i !== j) })} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={ordered}
          onChange={(e) => update({ ordered: e.target.checked })} data-tool="settings"
        />
        有序
      </label>
      <button
        className="btn btn-primary btn-sm"
        data-tour="goal-real-subsubmit"
        disabled={busy || !!lines.error || items.some((n) => !n.trim()) || (!count && ordered === !!parent.ordered)}
        onClick={save} data-tool="command"
      >
        {count ? (inTaskTree ? '总览设置并添加 · ' + count : '确认拆解 · ' + count) : '保存顺序'}
      </button>
    </div>
  );
}
