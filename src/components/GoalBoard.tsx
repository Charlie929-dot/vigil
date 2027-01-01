import { inThemeTools } from './themeTools';
import { ComposerContextActions, ComposerContextReferenceChip } from './composer/contextChipParts';
import { AttachmentFilePreview } from './AttachmentFilePreview';
import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { useLook } from './Appearance';
import { GoalComposer } from './GoalComposer';
import {
  AttachmentPreviewContext,
  GoalAttachments,
  AttachmentButton,
  uploadGoalAttachmentFiles,
  useLibrary,
  type UploadGoalAttachmentInput,
} from './GoalAttachments';
import {
  InlineAttachmentEditor, cachedFiles, composerKey, inlineParts,
  normalizeExtractedPlainText,
  type InlineAttachmentEditorHandle,
  type StagedAttachmentItem,
} from './InlineAttachmentEditor';
import { localDay, overdueLabel } from '../engine/goalDays';
import { buildGoalSyncPrompt, GOAL_PLAYBOOK_PRESETS } from '../engine/exploration';
import { currentOccurrence, periods, reminderMinutes, repeats } from '../engine/planAlerts';
import {
  buildTodayTimeline,
  formatClock,
  formatSlotDelta,
  sortChronologically,
  taskTimeWindow,
  type FocusSlot,
  type TaskTimeWindow,
} from '../engine/goalTimeline';
import {
  Paperclip,
  Archive,
  ArrowDown,
  ArrowUp,
  BellOff,
  Bot,
  CalendarClock,
  Clock3,
  ClockAlert,
  ClockFading,
  ClockArrowUp,
  CalendarDays,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  CornerLeftUp,
  Crosshair,
  StickyNote,
  NotebookPen,
  FileText,
  Pencil,
  ListChecks,
  ListTree,
  Minus,
  Plus,
  X,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GripVertical,
  HelpCircle,
  History,
  Inbox,
  MoreHorizontal,
  Monitor,
  Scissors,
  Search,
  SlidersHorizontal,
  Target,
  Trash2,
} from 'lucide-react';
import { GoalPopover } from './GoalPopover';
import { GoalExpectationDetails } from './GoalExpectationDetails';
import { GoalLines, useGoalLines } from './GoalLines';
import { copyGoalText } from '../engine/goalClipboard';
import { inTour, preferences } from '../engine/tourFrame';
import { formatFocusCompact, formatFocusVerbose } from '../engine/focusLedger';
import { describeGoalExpectation } from '../engine/focusStatus';
import { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, type ReactNode } from 'react';
import { goalBranches, goalNoteLimit, revealGoal } from '../engine/goalTree';
import {
  COPY_FIELDS,
  type CopyField,
  subtreeItems,
  getSubtreeSelectionState,
  toggleSubtreeSelection,
  toggleSingleSelection,
  selectUncompletedIds,
  uniqueRootGoalIds,
  formatSingleGoalPlain,
  formatSelectedGoalsMarkdown,
  fetchGoalAttachmentsByRoot,
} from '../engine/goalCopy';
import type { NotifyToast } from './VerdictToast';
import { isArchivedGoal, latest, unreadGoals } from '../engine/goals';
import {
  GOAL_SEARCH_VIEW_LABELS,
  searchGoals,
  splitHighlightSegments,
  type GoalSearchView,
} from '../engine/goalSearch';
import type { useGoals } from '../engine/useGoals';
import type { CompanionStatus, FocusTask as Task, GoalExpectationCredential, GoalNoteAttachment } from '../types';
import { useGoalDrag } from './useGoalDrag';
import './goalBoard.css';

type Goals = ReturnType<typeof useGoals>;
import { createPortal } from 'react-dom';
import { needsTime } from '../engine/goalTree';
import { GoalSchedule, type ScheduleHandle } from './GoalSchedule';

const goalPlanFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const goalNoteFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

// Each target has a separate key, so typing never rewrites the entire goal tree.
class DraftMap<V> extends Map<string, V> {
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
type Draft = { items: string[]; value: string; ordered: boolean };
function SplitDraft({
  parent,
  drafts,
  goals,
  close,
}: {
  parent: Task;
  drafts: Map<string, Draft>;
  goals: Goals;
  close: () => void;
}) {
  const [draft, set] = useState<Draft>(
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
  const update = (change: Partial<Draft>) => {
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
          placeholder="输入子任务，回车暂存"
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
        {count ? '确认拆解 · ' + count : '保存顺序'}
      </button>
    </div>
  );
}

function CopyFieldsList({
  fields,
  busy,
  canAttach,
  onChange,
}: {
  fields: CopyField[];
  busy: boolean;
  canAttach: boolean;
  onChange: (next: CopyField[]) => void;
}) {
  return (
    <>
      <fieldset className="gt-copy-fields" disabled={busy}>
        <legend className="sr-only">附加信息</legend>
        {COPY_FIELDS.map((field, index) => {
          const Icon = [Clock3, StickyNote, Paperclip, Monitor][index];
          const unavailable = field === '附件名称和路径' && !canAttach;
          return (
            <label key={field} title={unavailable ? '需在桌面端复制附件路径' : undefined}>
              <Icon size={15} />
              {field}
              <input
                type="checkbox"
                data-tool="settings"
                checked={fields.includes(field)}
                disabled={unavailable}
                onChange={(e) =>
                  onChange(e.target.checked ? [...fields, field] : fields.filter((f) => f !== field))
                }
              />
              <span>
                <Check size={12} strokeWidth={3} />
              </span>
            </label>
          );
        })}
      </fieldset>
      {fields.includes('附件名称和路径') && (
        <div className="gt-copy-hint">分享前请检查路径中的个人信息</div>
      )}
    </>
  );
}

function CopyFieldsDisclosure({
  fields,
  busy,
  canAttach,
  onChange,
  className,
}: {
  fields: CopyField[];
  busy: boolean;
  canAttach: boolean;
  onChange: (next: CopyField[]) => void;
  className?: string;
}) {
  return (
    <details className={'gt-copy-disclosure' + (className ? ' ' + className : '')}>
      <summary data-tool="command">
        <ChevronRight size={13} className="gt-copy-chevron" aria-hidden="true" />
        <span>{fields.length ? `附加信息 · 已选 ${fields.length} 项` : '附加信息'}</span>
      </summary>
      <div className="gt-copy-disclosure-body">
        <CopyFieldsList fields={fields} busy={busy} canAttach={canAttach} onChange={onChange} />
      </div>
    </details>
  );
}

type CopyRangeMode = 'self' | 'uncompleted' | 'all' | 'custom';

function GoalCopy({
  target,
  tasks,
  root,
  childrenByParent,
}: {
  target: Task;
  tasks: Task[];
  root: string;
  childrenByParent: Map<string, Task[]>;
}) {
  const library = useLibrary();
  const subtree = useMemo(
    () => subtreeItems(tasks, target.id, childrenByParent),
    [tasks, target.id, childrenByParent],
  );
  const hasChildren = subtree.length > 1;
  const allSubtreeIds = useMemo(() => subtree.map((item) => item.task.id), [subtree]);
  const subtreeIdSet = useMemo(() => new Set(allSubtreeIds), [allSubtreeIds]);
  const uncompletedIds = useMemo(
    () => selectUncompletedIds(subtree.map((item) => item.task)),
    [subtree],
  );
  const [rangeMode, setRangeMode] = useState<CopyRangeMode>(() =>
    uncompletedIds.length > 0 ? 'uncompleted' : 'all',
  );
  const [customSelectedIds, setCustomSelectedIds] = useState<string[]>(() =>
    uncompletedIds.length > 0 ? uncompletedIds : allSubtreeIds,
  );
  const activeCustomIds = useMemo(
    () => customSelectedIds.filter((id) => subtreeIdSet.has(id)),
    [customSelectedIds, subtreeIdSet],
  );
  const effectiveSelectedIds = useMemo(() => {
    if (!hasChildren || rangeMode === 'self') return [target.id];
    if (rangeMode === 'uncompleted') return uncompletedIds;
    if (rangeMode === 'all') return allSubtreeIds;
    return activeCustomIds;
  }, [hasChildren, rangeMode, target.id, uncompletedIds, allSubtreeIds, activeCustomIds]);
  const activeCustomSet = useMemo(() => new Set(activeCustomIds), [activeCustomIds]);
  const [fields, setFields] = useState<CopyField[]>([]);
  const [result, setResult] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const usePlainSingle = !hasChildren || rangeMode === 'self';

  async function copy() {
    if (!usePlainSingle && !effectiveSelectedIds.length) return;
    setBusy(true);
    setResult('');
    setCopied(false);
    let error = '附件读取失败，请检查文件后重试';
    try {
      let attachmentsByRoot: Map<string, string[]> | undefined;
      if (fields.includes('附件名称和路径') && library?.goalAttachments) {
        attachmentsByRoot = await fetchGoalAttachmentsByRoot(
          [root],
          library.goalAttachments,
          () => active.current,
        );
        if (!active.current) return;
      }
      const text = usePlainSingle
        ? formatSingleGoalPlain(target, fields, attachmentsByRoot?.get(root))
        : formatSelectedGoalsMarkdown({
            tasks,
            roots: [target],
            selectedIds: new Set(effectiveSelectedIds),
            fields,
            attachmentsByRoot,
            childrenByParent,
          });
      error = '无法访问剪贴板，请检查权限';
      await copyGoalText(text);
      if (active.current) setCopied(true);
    } catch {
      if (active.current) setResult(error);
    } finally {
      if (active.current) setBusy(false);
    }
  }

  function selectRange(nextMode: CopyRangeMode) {
    setResult('');
    setCopied(false);
    if (nextMode === 'custom' && rangeMode !== 'custom') {
      setCustomSelectedIds(effectiveSelectedIds);
    }
    setRangeMode(nextMode);
  }

  return (
    <div className="gt-copy-popover">
      <div className="gt-copy-actions is-single is-top" aria-live="polite">
        <button
          type="button"
          disabled={busy || (!usePlainSingle && !effectiveSelectedIds.length)}
          data-copied={copied}
          onClick={() => void copy()}
          data-tool="command"
        >
          {copied ? (
            <CopySuccess />
          ) : (
            <>
              <Copy size={15} />
              {usePlainSingle ? '复制文字' : `复制（${effectiveSelectedIds.length} 项）`}
            </>
          )}
        </button>
      </div>
      {result && <div className="gt-copy-hint is-error" role="alert">{result}</div>}
      {hasChildren && (
        <div className="gt-copy-tree">
          <div className="gt-copy-segment" role="group" aria-label="复制范围">
            {([
              ['self', '仅本条', false],
              ['uncompleted', '未完成', uncompletedIds.length === 0],
              ['all', '全部', false],
              ['custom', '自选', false],
            ] as const).map(([mode, label, disabled]) => (
              <button
                key={mode}
                type="button"
                aria-pressed={rangeMode === mode}
                disabled={busy || disabled}
                title={disabled ? '无未完成项' : undefined}
                onClick={() => selectRange(mode)}
                data-tool="command"
              >
                {label}
              </button>
            ))}
          </div>
          {rangeMode === 'custom' && (
            <div className="gt-copy-tree-list" role="group" aria-label="选择要复制的目标项">
              {subtree.map(({ task: item, depth }) => {
                const state = getSubtreeSelectionState(tasks, item.id, activeCustomSet, childrenByParent);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="checkbox"
                    aria-checked={state === 'checked' ? true : state === 'indeterminate' ? 'mixed' : false}
                    className="gt-copy-tree-item"
                    disabled={busy}
                    style={{ paddingLeft: `${Math.min(depth, 5) * 14 + 6}px` }}
                    onClick={() => {
                      setResult('');
                      setCopied(false);
                      setCustomSelectedIds(
                        toggleSubtreeSelection(tasks, item.id, activeCustomIds, childrenByParent),
                      );
                    }}
                    data-tool="settings"
                  >
                    <span className="gt-cbox" data-state={state} aria-hidden="true">
                      {state === 'checked' ? (
                        <Check size={12} strokeWidth={3} />
                      ) : state === 'indeterminate' ? (
                        <Minus size={12} strokeWidth={3} />
                      ) : null}
                    </span>
                    <span className={'gt-copy-tree-name' + (item.done ? ' gt-done' : '')}>{item.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      <CopyFieldsDisclosure
        fields={fields}
        busy={busy}
        canAttach={!!library?.goalAttachments}
        onChange={(next) => {
          setResult('');
          setCopied(false);
          setFields(next);
        }}
      />
    </div>
  );
}

type Action = 'copy' | 'more' | 'note' | 'split' | 'day' | 'expect' | 'attachments';
type Popup = { anchor: HTMLElement; mode: Action; id: string; root: string; pool: boolean };
type GoalView = 'today' | 'later' | 'round' | 'waiting' | 'archive';
export type GoalCommand =
  | { id: string; mode: 'locate' | 'schedule'; seq: number }
  | { mode: 'search'; seq: number };

const GOAL_VIEW_LABELS: Record<GoalView, string> = {
  today: '今日',
  later: '以后',
  round: '本轮',
  waiting: '待安排',
  archive: '已归档',
};

function renderHighlighted(text: string, words: string[]): ReactNode {
  if (!words.length) return text;
  return splitHighlightSegments(text, words).map((seg, i) =>
    seg.hit ? <mark key={i} className="gt-search-mark">{seg.text}</mark> : <Fragment key={i}>{seg.text}</Fragment>,
  );
}

function revealCompleted(el?: HTMLElement | null) {
  let group = el?.closest<HTMLDetailsElement>('details.gt-completed');
  while (group) {
    group.open = true;
    group = group.parentElement?.closest<HTMLDetailsElement>('details.gt-completed');
  }
}

function revealAndFocusNode(container: HTMLElement | null, targetId: string, focusLabel = true) {
  if (!container || !targetId) return false;
  const escaped = CSS.escape(targetId);
  const node = container.querySelector<HTMLElement>(`[data-node="${escaped}"]`);
  if (!node) return false;
  const label = node.querySelector<HTMLButtonElement>(':scope > .gt-item .gt-label')
    ?? node.querySelector<HTMLButtonElement>('.gt-label');
  if (label) {
    revealCompleted(label);
    if (focusLabel) label.focus({ preventScroll: true });
    label.scrollIntoView({ block: 'nearest' });
    return true;
  }
  const details = node.querySelector<HTMLDetailsElement>('details');
  if (details) details.open = true;
  const summary = node.querySelector<HTMLElement>('summary');
  if (focusLabel) summary?.focus({ preventScroll: true });
  node.scrollIntoView({ block: 'nearest' });
  return true;
}

export function GoalBoard({
  attachmentPeers, goalPeers, goalCredentials, onAddTask, available,
  searchHost,
  scheduleHost,
  goals,
  locked, roundMembers, liveGoalTotals, activeRoundGoalIds, busyRound, changeRoundTask,
  onToggle,
  onHistory,
  onRemove,
  onNotify,
  command,
  trash,
}: {
  attachmentPeers?: string[];
  goalPeers?: CompanionStatus;
  goalCredentials?: GoalExpectationCredential[];
  onAddTask: (name: string, plan: 'none' | number, planEnd?: number, plannedDay?: string) => Promise<boolean>;
  available: Task[];
  searchHost: HTMLDivElement | null;
  scheduleHost: HTMLDivElement | null;
  goals: Goals;
  locked: boolean;
  roundMembers: Task[];
  liveGoalTotals?: Map<string, number>;
  activeRoundGoalIds?: Set<string>;
  busyRound: boolean;
  changeRoundTask: (task: Task, action: 'add' | 'complete' | 'remove') => Promise<void>;
  onToggle: (id: string) => void;
  onHistory: (root: string) => void;
  onRemove: (id: string) => void;
  onNotify?: NotifyToast;
  command?: GoalCommand;
  trash: ReactNode;
}) {
  const regionLook = useLook('goals');
  const library = useLibrary();
  const simulatedAttachments = Boolean(useContext(AttachmentPreviewContext));
  const { state: s, tasks, dispatch } = goals;
  const preview = useRef<HTMLDivElement>(null);
  const delay = useRef<number | undefined>(undefined);
  const [hover, setHover] = useState<{ anchor: HTMLElement; text: string; note?: Popup }>();
  function hidePreview() {
    window.clearTimeout(delay.current);
    setHover(undefined);
  }
  function leavePreview() {
    window.clearTimeout(delay.current);
    if (!hover?.note) return hidePreview();
    // Allow the pointer to cross the gap between the row and the preview.
    delay.current = window.setTimeout(hidePreview, 250);
  }
  function showPreview(anchor: HTMLElement, text: string, note?: Popup) {
    if (note && hover?.note?.id === note.id && hover.anchor !== anchor) {
      window.clearTimeout(delay.current);
      return;
    }
    hidePreview();
    if (popup) return;
    delay.current = window.setTimeout(() => {
      if (anchor.isConnected && anchor.matches(':hover') && !anchor.closest('.dragging'))
        setHover({ anchor, text, note });
    }, 160);
  }
  useLayoutEffect(() => {
    const tip = preview.current;
    if (!tip || !hover) return;
    tip.showPopover();
    const rect = hover.anchor.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 12)) + 'px';
    const gap = hover.note ? 0 : 6;
    const top = rect.top > tip.offsetHeight + 12 ? rect.top - tip.offsetHeight - gap : rect.bottom + gap;
    tip.style.top = Math.max(8, Math.min(top, innerHeight - tip.offsetHeight - 8)) + 'px';
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hidePreview();
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      if (tip.matches(':popover-open')) tip.hidePopover();
    };
  }, [hover]);
  const [foldOverrides, setFoldOverrides] = useState(new Map<string, boolean>());
  const [editing, setEditing] = useState<string>();
  const renameRef = useRef<HTMLTextAreaElement>(null);
  const [poppedId, setPoppedId] = useState<string>();
  const popTimer = useRef<number | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [notes] = useState(
    () =>
      new DraftMap<string>(
        'vigil.goal.note.',
        () => setFailed(true),
        (x) => typeof x === 'string' && x.length <= goalNoteLimit,
      ),
  );
  const [drafts] = useState(
    () =>
      new DraftMap<Draft>(
        'vigil.goal.split.',
        () => setFailed(true),
        (x) =>
          Array.isArray(x?.items) &&
          x.items.length <= 300 &&
          x.items.every((n: unknown) => typeof n === 'string' && n.length <= goalNoteLimit) &&
          typeof x.value === 'string' &&
          x.value.length <= 64000 &&
          typeof x.ordered === 'boolean',
      ),
  );
  useEffect(() => {
    if (!s) return;
    const ids = new Set(tasks.map((t) => t.id));
    for (const item of s.trash) {
      ids.add(item.task.id);
      for (const child of item.descendants ?? []) ids.add(child.id);
    }
    for (const map of [notes, drafts]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
  }, [s]);
  const [popup, setPopup] = useState<Popup>();
  const [review, setReview] = useState<string[]>([]);
  const [batchMode, setBatchMode] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [multiPicked, setMultiPicked] = useState<string[]>([]);
  const [copyFieldsState, setCopyFieldsState] = useState<CopyField[]>([]);
  const [copyFieldsOpen, setCopyFieldsOpen] = useState(false);
  const copyFieldsRef = useRef<HTMLDivElement>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyDone, setCopyDone] = useState(false);
  const [copyError, setCopyError] = useState('');
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!copyDone) return;
    const timer = window.setTimeout(() => setCopyDone(false), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [copyDone]);
  useEffect(() => {
    if (!copyFieldsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!copyFieldsRef.current?.contains(event.target as Node) && !inThemeTools(event.target)) {
        setCopyFieldsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setCopyFieldsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [copyFieldsOpen]);
  const [highlightedId, setHighlightedId] = useState<string>();
  const highlightTimer = useRef<number | undefined>(undefined);
  const lastCommandSeq = useRef(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchCursor, setMatchCursor] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const [collabCopy, setCollabCopy] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (collabCopy !== 'copied') return;
    const timer = window.setTimeout(() => setCollabCopy('idle'), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [collabCopy]);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteDraftText, setNoteDraftText] = useState('');
  const [noteStaged, setNoteStaged] = useState<StagedAttachmentItem[]>([]);
  const [noteError, setNoteError] = useState('');
  const [previewNote, setPreviewNote] = useState<GoalNoteAttachment>();
  const editEditorRef = useRef<InlineAttachmentEditorHandle>(null);
  const noteEditorRef = useRef<InlineAttachmentEditorHandle>(null);
  const [editingNote, setEditingNote] = useState<{
    id: string;
    text: string;
    legacy?: boolean;
    existingAttachments: GoalNoteAttachment[];
    stagedAttachments: StagedAttachmentItem[];
    error?: string;
  } | null>(null);
  const [noteOwner, setNoteOwner] = useState<string>();
  const notePopupId = popup?.mode === 'note' ? popup.id : undefined;
  const activeNote = useRef(notePopupId);
  useLayoutEffect(() => {
    activeNote.current = notePopupId;
    return () => { activeNote.current = undefined; };
  }, [notePopupId]);
  useEffect(() => {
    setEditingNote(null);
    setPreviewNote(undefined);
    const text = notePopupId ? (notes.get(notePopupId) ?? '') : '';
    setNoteOwner(notePopupId);
    setNoteStaged(notePopupId ? cachedFiles(composerKey(goals.composer, 'note/' + notePopupId), text) : []);
    setNoteError('');
    setNoteDraftText(text);
  }, [notePopupId, notes, goals.composer]);
  const [view, setView] = useState<GoalView>('today');
  const open = view === 'waiting';
  const [now, setNow] = useState(() => Date.now());
  const [slotOffscreen, setSlotOffscreen] = useState(false);
  const [flashSlotId, setFlashSlotId] = useState<string>();
  const flashTimer = useRef<number | undefined>(undefined);
  const lastLocatedRef = useRef<{ view: GoalView; id: string | undefined }>({ view: 'today', id: undefined });
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 30_000);
    const onVis = () => {
      if (!document.hidden) tick();
    };
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  const [checked, setChecked] = useState<string[]>([]);
  const [busyDay, setBusyDay] = useState(false);
  const timeline = useRef<ScheduleHandle>(null);
  const [showCalendar, setShowCalendar] = useState(false);
  const previousRound = useRef({ locked, members: roundMembers });
  useLayoutEffect(() => {
    const previous = previousRound.current;
    previousRound.current = { locked, members: roundMembers };
    // Starting or ending a timer swaps the source of the selection.
    if (!showCalendar || previous.locked !== locked) return;
    const previousIds = new Set(previous.members.map(task => task.id));
    if (roundMembers.some(task => !previousIds.has(task.id))) setShowCalendar(false);
  }, [locked, roundMembers, showCalendar]);

  const [schedule, setSchedule] = useState<string[]>([]);
  useEffect(() => {
    setSchedule((prev) => {
      if (!prev.length) return prev;
      const ids = new Set(tasks.map((t) => t.id));
      const next = prev.filter((id) => ids.has(id));
      return next.length === prev.length ? prev : next;
    });
    setMultiPicked((prev) => {
      if (!prev.length) return prev;
      const ids = new Set(tasks.map((t) => t.id));
      const next = prev.filter((id) => ids.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [tasks]);
  function arrange(ids: string[]) {
    setSchedule(ids);
    setShowCalendar(true);
  }
  const list = useRef<HTMLDivElement>(null);
  const jump = useRef<{ id: string; focus: boolean } | null>(null);
  const flashHighlight = useCallback((id: string) => {
    setHighlightedId(id);
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlightedId(undefined), 2400);
  }, []);
  const checkSlotVisibility = useCallback(() => {
    const container = list.current;
    if (!container) return;
    const anchor = container.querySelector<HTMLElement>('.gt-live [data-slot-anchor="true"]');
    if (!anchor) {
      setSlotOffscreen(false);
      return;
    }
    const cRect = container.getBoundingClientRect();
    const aRect = anchor.getBoundingClientRect();
    const offscreen = aRect.bottom < cRect.top + 12 || aRect.top > cRect.bottom - 12;
    setSlotOffscreen(offscreen);
  }, []);
  const locateFocusSlot = useCallback((flash = false) => {
    const container = list.current;
    const anchor = container?.querySelector<HTMLElement>('.gt-live [data-slot-anchor="true"]');
    if (!container || !anchor) return;
    const cRect = container.getBoundingClientRect();
    const aRect = anchor.getBoundingClientRect();
    const targetTop = container.scrollTop + (aRect.top - cRect.top) - Math.max(12, (cRect.height - aRect.height) / 3);
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'instant' });
    if (flash && anchor.dataset.node) {
      setFlashSlotId(anchor.dataset.node);
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashSlotId(undefined), 900);
    }
    requestAnimationFrame(checkSlotVisibility);
  }, [checkSlotVisibility]);
  const showSaved = useCallback((destination: GoalView) => {
    setView(destination);
    if (destination !== 'today') list.current?.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const target = jump.current;
    jump.current = null;
    if (!target) {
      if (view !== 'today') list.current?.scrollTo(0, 0);
      return;
    }
    revealAndFocusNode(list.current, target.id, target.focus);
  }, [view]);
  useEffect(() => {
    hidePreview();
    return () => window.clearTimeout(delay.current);
  }, [popup]);
  const { beginDrag, guardClick } = useGoalDrag(
    tasks,
    (action) => void dispatch(action),
    (id) => arrange([id]),
    timeline,
  );
  useEffect(() => () => {
    window.clearTimeout(popTimer.current);
    window.clearTimeout(highlightTimer.current);
  }, []);
  useEffect(() => {
    if (!command || command.seq === lastCommandSeq.current) return;
    lastCommandSeq.current = command.seq;
    if (command.mode === 'search') {
      requestAnimationFrame(() => {
        const input = searchInputRef.current;
        if (!input) return;
        input.focus({ preventScroll: true });
        input.select();
      });
      return;
    }
    const archivedGoal = command.mode === 'locate'
      ? s?.goals.find(goal => isArchivedGoal(goal) && latest(goal).items.some(item => item.id === command.id))
      : undefined;
    const found = archivedGoal
      ? latest(archivedGoal).items.find(item => item.id === command.id) ?? latest(archivedGoal).items[0]
      : tasks.find(t => t.id === command.id);
    if (!found) return;
    const nextView: GoalView = archivedGoal ? 'archive' :
      found.backlog && !found.linked
        ? 'waiting'
        : goals.calendar.later.has(found.id)
          ? 'later'
          : 'today';
    const domTargetId = archivedGoal ? archivedGoal.id : found.id;
    setSearchQuery('');
    setMatchCursor(0);
    if (!archivedGoal) setFoldOverrides((prev) => revealGoal(tasks, found.id, prev));
    jump.current = { id: domTargetId, focus: true };
    setView(nextView);
    flashHighlight(domTargetId);
    if (command.mode === 'schedule') {
      arrange([found.id]);
    }
    requestAnimationFrame(() => {
      revealAndFocusNode(list.current, domTargetId, true);
    });
  }, [command, tasks, goals.calendar.later, s, flashHighlight]);
  useEffect(() => {
    if (!goals.calendar.overdue.size && batchMode) { setBatchMode(false); setReview([]); }
  }, [goals.calendar.overdue.size, batchMode]);
  const capture = useRef(s?.captureUndo?.token);
  const loaded = useRef(!!s);
  useEffect(() => {
    if (!s) return;
    const token = s.captureUndo?.token;
    if (loaded.current && token && token !== capture.current) {
      const parent = s.captureUndo?.parent;
      if (parent) setFoldOverrides(prev => new Map(prev).set(parent, false));
      onNotify?.('slate', parent ? '已拆解' : '已添加', undefined, () => {
        void dispatch({ type: 'undoCapture', token });
      });
    }
    loaded.current = true;
    capture.current = token;
  }, [s, dispatch, onNotify]);
  const notifiedDay = useRef('');
  useEffect(() => {
    if (!s?.autoDay || s.autoDay !== goals.calendar.today || notifiedDay.current === s.autoDay || !s.dayUndo?.length) return;
    const revisions = new Map(s.dayUndo.map(item => [item.id, item.revision]));
    const matches = s.goals.filter(g => revisions.has(g.id) && revisions.get(g.id) === g.revision &&
      latest(g).label === '自动顺延' && localDay(latest(g).at) === s.autoDay);
    if (matches.length !== revisions.size) return;
    notifiedDay.current = s.autoDay;
    onNotify?.('slate', '已自动顺延 ' + matches.length + ' 项到今天', undefined, () => {
      void dispatch({ type: 'undoDay', expected: s.dayUndo });
    });
  }, [s, goals.calendar.today, dispatch, onNotify]);

  const searchResult = useMemo(
    () => searchGoals(s, goals.calendar.later, searchQuery),
    [s, goals.calendar.later, searchQuery],
  );
  const isSearching = searchResult.words.length > 0;
  const activeMatches = useMemo(() => {
    if (!isSearching) return [];
    if (view === 'round') {
      return roundMembers
        .filter((task) => searchResult.directIds.has(task.id))
        .map((task) => ({ id: task.id, domId: task.id }));
    }
    return searchResult.allMatches
      .filter((m) => m.view === view)
      .map((m) => ({ id: m.task.id, domId: m.view === 'archive' ? m.rootId : m.task.id }));
  }, [isSearching, view, roundMembers, searchResult]);
  const clampedMatchCursor = activeMatches.length ? Math.min(matchCursor, activeMatches.length - 1) : 0;
  const otherViewMatches = useMemo(() => {
    if (!isSearching) return [];
    return (['today', 'later', 'waiting', 'archive'] as GoalSearchView[])
      .filter((v) => v !== view && searchResult.countsByView[v] > 0)
      .map((v) => ({ view: v, label: GOAL_SEARCH_VIEW_LABELS[v], count: searchResult.countsByView[v] }));
  }, [isSearching, view, searchResult]);
  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setMatchCursor(0);
  }, []);
  const stepSearchMatch = useCallback((delta: number) => {
    if (!activeMatches.length) return;
    const nextIdx = (clampedMatchCursor + delta + activeMatches.length) % activeMatches.length;
    setMatchCursor(nextIdx);
    const chosen = activeMatches[nextIdx];
    if (!chosen) return;
    flashHighlight(chosen.domId);
    requestAnimationFrame(() => {
      revealAndFocusNode(list.current, chosen.domId, false);
    });
  }, [activeMatches, clampedMatchCursor, flashHighlight]);

  const archived = s ? s.goals.filter(isArchivedGoal) : [];
  const archivedIds = new Set(archived.map((g) => g.id));
  const { today, yesterday, tomorrow, days, later, overdue, eligible } = goals.calendar;
  const allRoots = s
    ? tasks.filter((t) => !t.parentId && (!t.backlog || t.linked) && !archivedIds.has(t.id))
    : [];
  const groupDone = !multiSelectMode && !open;
  const visibleRoots = groupDone ? allRoots.filter(t => !t.done) : allRoots;
  const completedRoots = groupDone
    ? allRoots.filter(t => t.done && later.has(t.id) === (view === 'later'))
    : [];
  const filteredVisibleRoots = isSearching
    ? visibleRoots.filter((t) => searchResult.visibleIds.has(t.id))
    : visibleRoots;
  const filteredCompletedRoots = isSearching
    ? completedRoots.filter((t) => searchResult.visibleIds.has(t.id))
    : completedRoots;
  const timelineData = buildTodayTimeline(
    filteredVisibleRoots.filter((t) => !later.has(t.id)),
    overdue,
    now,
  );
  const focusSlot: FocusSlot | null = view === 'today' && !isSearching ? timelineData.focusSlot : null;
  const focusSlotId = focusSlot?.task.id;

  useEffect(() => {
    if (!s) return;
    if (view !== 'today') {
      lastLocatedRef.current.view = view;
      setSlotOffscreen(false);
      return;
    }
    if (!focusSlotId) {
      lastLocatedRef.current = { view: 'today', id: undefined };
      setSlotOffscreen(false);
      return;
    }
    if (jump.current || editing || popup) return;
    const prev = lastLocatedRef.current;
    if (prev.view !== 'today' || !prev.id) {
      lastLocatedRef.current = { view: 'today', id: focusSlotId };
      const frame = requestAnimationFrame(() => locateFocusSlot());
      return () => cancelAnimationFrame(frame);
    }
    if (prev.id !== focusSlotId) {
      lastLocatedRef.current = { view: 'today', id: focusSlotId };
    }
    const frame = requestAnimationFrame(checkSlotVisibility);
    return () => cancelAnimationFrame(frame);
  }, [s, view, focusSlotId, timelineData.timed.length, editing, popup, locateFocusSlot, checkSlotVisibility]);

  if (!s) return null;
  const close = () => setPopup((prev) => (prev === popup ? undefined : prev));
  const target = popup ? tasks.find((t) => t.id === popup.id) : undefined;

  const childrenByParent = new Map<string, Task[]>();
  for (const t of tasks)
    if (t.parentId) {
      const children = childrenByParent.get(t.parentId) ?? [];
      children.push(t);
      childrenByParent.set(t.parentId, children);
    }
  for (const parent of tasks) {
    const children = childrenByParent.get(parent.id);
    if (!parent.ordered && children?.some(t => typeof t.plan === 'number'))
      childrenByParent.set(parent.id, sortChronologically(children, now));
  }
  const chosen = new Set(roundMembers.map((t) => t.id)),
    waiting = tasks.filter((t) => t.backlog),
    batch = waiting.filter((t) => checked.includes(t.id));
  const patch = (id: string, p: Partial<Pick<Task, 'ordered' | 'folded'>>) =>
    void dispatch({ type: 'tree', op: 'edit', ids: [id], patch: p });
  function move(id: string, place: 'active' | 'backlog' | 'before' | 'inside' | 'after', target?: string) {
    if (id) void dispatch({ type: 'tree', op: 'move', id, place, target });
  }
  const planning = tasks.filter((t) => schedule.includes(t.id));
  const unread = new Set(unreadGoals(s).map(g => g.id));
  const pendingIds = [...overdue];
  const selectedOverdue = review.filter(id => overdue.has(id));
  const carriedTitle = [...overdue].every(id => days.get(id) === yesterday) ? '昨日未完成' : '此前未完成';
  async function processDay(ids: string[], destination: string, reason?: string) {
    if (!ids.length || busyDay) return;
    setBusyDay(true);
    try {
      if (await dispatch({ type: 'reschedule', ids, destination, reason })) {
        if (locked) {
          const moved = new Set(ids);
          const parentOf = new Map(tasks.map(t => [t.id, t.parentId]));
          for (const task of tasks) {
            for (let parent = task.parentId, depth = 0; parent && depth < 32; parent = parentOf.get(parent), depth++) {
              if (moved.has(parent)) { moved.add(task.id); break; }
            }
          }
          for (const task of roundMembers) {
            if (moved.has(task.id)) await changeRoundTask(task, 'remove');
          }
        }
        close();
        setReview([]);
        setBatchMode(false);
        const previous = view;
        const nextView = previous === 'later' && destination === today ? 'today' : previous;
        const count = ids.length;
        const label = destination === today ? `已顺延 ${count} 项到今天`
          : destination === 'waiting' ? `已暂存 ${count} 项到待安排`
          : destination === 'complete' ? `已完成 ${count} 项`
          : destination === 'abandon' ? `已放弃 ${count} 项`
          : destination === tomorrow ? `已延期 ${count} 项到明天`
          : `已延期 ${count} 项到 ${Number(destination.slice(5, 7))}月${Number(destination.slice(8, 10))}日`;
        setView(nextView);
        onNotify?.('slate', label, undefined, () => {
          void (async () => {
            if (await dispatch({ type: 'undoDay' })) {
              setView(previous);
              onNotify?.('slate', '已撤销跨日处理');
            } else {
              onNotify?.('crimson', '目标已有新变化，无法撤销');
            }
          })();
        });
      }
    } finally {
      setBusyDay(false);
    }
  }
  const todayTabCount = visibleRoots.filter((t) => !later.has(t.id)).length;
  const futureTabCount = visibleRoots.filter((t) => later.has(t.id)).length;
  const future = filteredVisibleRoots
    .filter((t) => later.has(t.id))
    .sort((a, b) => {
      const dayCmp = days.get(a.id)!.localeCompare(days.get(b.id)!);
      if (dayCmp !== 0) return dayCmp;
      const wa = taskTimeWindow(a, now)?.start ?? Infinity;
      const wb = taskTimeWindow(b, now)?.start ?? Infinity;
      return wa - wb;
    });
  const currentRoots = [
    ...timelineData.overdue,
    ...timelineData.timed.map((entry) => entry.task),
    ...timelineData.untimed,
  ];
  const roots = [...(view === 'later' ? future : currentRoots), ...filteredCompletedRoots];
  const firstRoot = roots[0];
  const waitingIds = new Set(waiting.map(t => t.id));
  const allPoolRoots = open ? waiting.filter(t => !t.parentId || !waitingIds.has(t.parentId)) : [];
  const poolRoots = isSearching
    ? allPoolRoots.filter(t => searchResult.visibleIds.has(t.id))
    : allPoolRoots;
  const filteredArchived = isSearching
    ? archived.filter(goal => latest(goal).items.some(item => searchResult.visibleIds.has(item.id)))
    : archived;
  const filteredRoundMembers = isSearching
    ? roundMembers.filter(task => searchResult.directIds.has(task.id))
    : roundMembers;
  const { branches, progress } = goalBranches([...new Set([...roots, ...poolRoots])], childrenByParent);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const anyBranchExpanded = [...branches].some((id) => {
    if (isSearching && searchResult.expandIds.has(id)) return true;
    const override = foldOverrides.get(id);
    if (override !== undefined) return !override;
    return !(taskById.get(id)?.folded ?? true);
  });
  const foldAll = (value: boolean) => setFoldOverrides(new Map([...branches].map(id => [id, value])));
  const multiVisibleRoots = open ? poolRoots : (view === 'today' || view === 'later') ? roots : [];
  const multiVisibleTasks = multiVisibleRoots.flatMap((root) =>
    subtreeItems(tasks, root.id, childrenByParent)
      .map((item) => item.task)
      .filter((t) => !isSearching || searchResult.visibleIds.has(t.id)),
  );
  const multiVisibleIds = multiVisibleTasks.map((t) => t.id);
  const multiVisibleIdSet = new Set(multiVisibleIds);
  const selectedMultiIds = multiPicked.filter((id) => multiVisibleIdSet.has(id));
  const selectedMultiSet = new Set(selectedMultiIds);
  const multiUncompletedIds = selectUncompletedIds(multiVisibleTasks);
  const selectedRemindedIds = selectedMultiIds.filter(
    (id) => reminderMinutes(taskById.get(id)?.remind).length > 0,
  );
  function toggleMultiSelectMode(next?: boolean) {
    const active = next ?? !multiSelectMode;
    setMultiSelectMode(active);
    setCopyFieldsOpen(false);
    setCopyError('');
    setCopyDone(false);
    if (active) {
      setBatchMode(false);
      setReview([]);
    } else {
      setMultiPicked([]);
    }
  }
  function toggleMultiNode(nodeId: string) {
    setCopyError('');
    setCopyDone(false);
    setMultiPicked(toggleSingleSelection(selectedMultiIds, nodeId));
  }
  async function copyBoardSelection() {
    if (!selectedMultiIds.length || copyBusy) return;
    setCopyBusy(true);
    setCopyError('');
    setCopyDone(false);
    let errMsg = '附件读取失败，请检查文件后重试';
    try {
      let attachmentsByRoot: Map<string, string[]> | undefined;
      if (copyFieldsState.includes('附件名称和路径') && library?.goalAttachments) {
        const rootIds = uniqueRootGoalIds(tasks, selectedMultiIds);
        attachmentsByRoot = await fetchGoalAttachmentsByRoot(
          rootIds,
          library.goalAttachments,
          () => mountedRef.current,
        );
        if (!mountedRef.current) return;
      }
      const text = formatSelectedGoalsMarkdown({
        tasks,
        roots: multiVisibleRoots,
        selectedIds: selectedMultiSet,
        fields: copyFieldsState,
        attachmentsByRoot,
        childrenByParent,
      });
      errMsg = '无法访问剪贴板，请检查权限';
      await copyGoalText(text);
      if (mountedRef.current) {
        setCopyDone(true);
        onNotify?.('emerald', `已复制 ${selectedMultiIds.length} 项目标`);
      }
    } catch {
      if (mountedRef.current) {
        setCopyError(errMsg);
        onNotify?.('crimson', errMsg);
      }
    } finally {
      if (mountedRef.current) setCopyBusy(false);
    }
  }
  const canScheduleMulti = view === 'today' || view === 'later';
  const multiBar = multiSelectMode && multiVisibleRoots.length > 0 ? (
    <div className="gt-batch-bar gt-copy-bar gt-multi-bar" role="region" aria-label="多选操作栏">
      <div className="gt-multi-bar-left">
        <strong className="gt-copy-bar-count">已选 {selectedMultiIds.length} 项</strong>
        <div className="gt-copy-bar-pills" role="group" aria-label="快捷选择">
          <button
            type="button"
            disabled={copyBusy || !multiUncompletedIds.length}
            onClick={() => {
              setCopyError('');
              setCopyDone(false);
              setMultiPicked(multiUncompletedIds);
            }}
            data-tool="command"
          >
            未完成
          </button>
          <button
            type="button"
            disabled={copyBusy}
            onClick={() => {
              setCopyError('');
              setCopyDone(false);
              setMultiPicked(multiVisibleIds);
            }}
            data-tool="command"
          >
            全选
          </button>
          <button
            type="button"
            disabled={copyBusy || !selectedMultiIds.length}
            onClick={() => {
              setCopyError('');
              setCopyDone(false);
              setMultiPicked([]);
            }}
            data-tool="command"
          >
            清空
          </button>
        </div>
      </div>
      <div className="gt-multi-bar-actions">
        <div className="gt-copy-bar-extra" ref={copyFieldsRef}>
          <button
            type="button"
            className="gt-copy-extra-btn"
            aria-expanded={copyFieldsOpen}
            aria-pressed={copyFieldsOpen || copyFieldsState.length > 0}
            title="选择附加信息"
            disabled={copyBusy}
            onClick={() => setCopyFieldsOpen((prev) => !prev)}
            data-tool="command"
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            <span>附加信息</span>
            {copyFieldsState.length > 0 && <b className="gt-copy-extra-count">{copyFieldsState.length}</b>}
          </button>
          {copyFieldsOpen && (
            <div className="gt-copy-extra-popover" role="group" aria-label="附加信息选项">
              <CopyFieldsList
                fields={copyFieldsState}
                busy={copyBusy}
                canAttach={!!library?.goalAttachments}
                onChange={(next) => {
                  setCopyError('');
                  setCopyDone(false);
                  setCopyFieldsState(next);
                }}
              />
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm gt-copy-bar-submit"
          disabled={copyBusy || !selectedMultiIds.length}
          data-copied={copyDone || undefined}
          onClick={() => void copyBoardSelection()}
          data-tool="command"
        >
          {copyDone ? (
            <CopySuccess />
          ) : (
            <>
              <Copy size={13} aria-hidden="true" />
              <span>复制</span>
            </>
          )}
        </button>
        {canScheduleMulti && (
          <button
            type="button"
            className="btn btn-sm gt-multi-action-btn"
            disabled={copyBusy || !selectedMultiIds.length}
            onClick={() => arrange(selectedMultiIds)}
            data-tool="command"
          >
            <CalendarClock size={13} aria-hidden="true" />
            <span>排期</span>
          </button>
        )}
        {canScheduleMulti && selectedRemindedIds.length > 0 && (
          <button
            type="button"
            className="btn btn-sm gt-multi-action-btn"
            disabled={copyBusy}
            onClick={() => void muteReminders(selectedRemindedIds)}
            data-tool="command"
          >
            <BellOff size={13} aria-hidden="true" />
            <span>关闭提醒</span>
          </button>
        )}
        <button
          type="button"
          className="gt-copy-bar-exit"
          disabled={copyBusy}
          onClick={() => toggleMultiSelectMode(false)}
          data-tool="command"
        >
          退出
        </button>
      </div>
      {copyError && <div className="gt-copy-bar-error" role="alert">{copyError}</div>}
    </div>
  ) : null;
  async function muteReminders(ids: string[]) {
    if (!ids.length) return;
    const ok = await dispatch({ type: 'tree', op: 'edit', ids, patch: { remind: [] } });
    if (ok) {
      setMultiPicked([]);
      setChecked([]);
      setMultiSelectMode(false);
      onNotify?.('emerald', `已关闭 ${ids.length} 项提醒`);
    }
  }

  function finishRename(t: Task, commit: boolean, rawValue?: string) {
    const value = (rawValue ?? renameRef.current?.value ?? t.name).trim();
    setEditing(undefined);
    if (commit && value && value !== t.name) {
      void dispatch({ type: 'tree', op: 'edit', ids: [t.id], patch: { name: value } });
    }
    requestAnimationFrame(() => {
      list.current
        ?.querySelector<HTMLButtonElement>('[data-node="' + CSS.escape(t.id) + '"] .gt-label')
        ?.focus({ preventScroll: true });
    });
  }
  function triggerComplete(t: Task, isSelected: boolean) {
    const completingRoot = !t.done && !t.parentId && !repeats(t);
    setPoppedId(t.id);
    window.clearTimeout(popTimer.current);
    popTimer.current = window.setTimeout(() => setPoppedId(undefined), 320);
    if (locked && isSelected && !t.done) {
      void changeRoundTask(t, 'complete');
    } else {
      onToggle(t.id);
    }
    if (completingRoot) {
      onNotify?.('slate', `已完成「${t.name}」· 已归档`, undefined, () => {
        void (async () => {
          if (await dispatch({ type: 'reopen', id: t.id })) {
            onNotify?.('emerald', '已恢复到今日目标');
          } else {
            onNotify?.('crimson', '无法撤销，请前往「已归档」恢复');
          }
        })();
      });
    }
  }

  function completedGroup(items: ReactNode[], forceOpen = false) {
    if (!items.length) return null;
    return (
      <details className="gt-completed" key={view + (forceOpen ? ':search' : '')} open={forceOpen || undefined}>
        <summary data-tool="command"><ChevronRight size={13} />已完成 · {items.length}</summary>
        {items}
      </details>
    );
  }

  function row(
    t: Task,
    root: string,
    pool: boolean,
    index = 0,
    ordered = false,
    timelineWin?: TaskTimeWindow,
    slotMeta?: {
      isAnchor: boolean;
      kind?: FocusSlot['kind'];
      progress?: number;
      tlFirst?: boolean;
      tlLast?: boolean;
    },
  ): ReactNode {
    const forcedOpen = isSearching && searchResult.expandIds.has(t.id);
    const folded = forcedOpen
      ? false
      : (branches.has(t.id) ? foldOverrides.get(t.id) : undefined) ?? t.folded ?? true;
    const allChildren = childrenByParent.get(t.id) ?? [];
    const children = isSearching
      ? allChildren.filter((c) => searchResult.visibleIds.has(c.id))
      : allChildren;
    const searchMatch = isSearching ? searchResult.matchById.get(t.id) : undefined;
    const siblings = t.parentId ? (childrenByParent.get(t.parentId) ?? []) : (pool ? poolRoots : roots);
    const siblingIndex = siblings.findIndex((item) => item.id === t.id);

    const draft = drafts.get(t.id);
    const draftCount = draft ? draft.items.length + Number(!!draft.value.trim()) : 0;
    const noteDraft = notes.get(t.id);
    const noteText = noteDraft !== undefined ? '草稿 · ' + (noteDraft || '待清空') : t.note;
    const notePreview = noteText ? Array.from(noteText).slice(0, 100).join('') + (noteText.length > 100 ? '…' : '') : '';
    const pick = () => {
      if (eligible.has(t.id) && !locked) void dispatch({ type: 'tree', op: 'pick', id: t.id });
    };

    const selected = chosen.has(t.id);
    const current = popup && popup.id === t.id && popup.pool === pool;
    const noteTarget = (anchor: HTMLElement): Popup => ({ mode: 'note', anchor, id: t.id, root, pool });
    function show(mode: Action, anchor: HTMLElement) {
      setPopup(current && popup.mode === mode ? undefined : { mode, anchor, id: t.id, root, pool });
    }
    const clockTitle = typeof t.plan === 'number' ? '编辑排期' : '安排时间';
    const occurrence = currentOccurrence(t, now);
    const when =
      typeof t.plan === 'number'
        ? goalPlanFormatter.format(occurrence ?? t.plan)
        : '';

    const day = days.get(t.id);
    const isOverdue = !!day && day < today && !t.done && !repeats(t) && (!!t.parentId || overdue.has(t.id));
    const first = firstRoot === t && !pool;
    const key = (pool ? 'p' : 'a') + t.id;
    const hasExpectation = !!t.expectedApps?.length || !!(t.expectedDomains && t.expectedDomains.length);
    const expectation = hasExpectation ? describeGoalExpectation(t) : null;
    const expectationLabel = expectation?.summary ? '预期：' + expectation.summary : '';
    const isLiveAnchor = !!slotMeta?.isAnchor && slotMeta.kind === 'active';
    const isNextAnchor = !!slotMeta?.isAnchor && slotMeta.kind === 'next';
    const showRail = !!timelineWin && !pool && !t.parentId;
    const inMultiSelect = multiSelectMode && (pool || view === 'today' || view === 'later');
    const isMultiPicked = inMultiSelect && selectedMultiSet.has(t.id);
    return (
      <div
        key={key}
        className="gt-tree"
        data-node={t.id}
        data-leaf={!children.length || undefined}
        data-timed={showRail || undefined}
        data-phase={showRail ? timelineWin.phase : undefined}
        data-tl-first={showRail && slotMeta?.tlFirst ? 'true' : undefined}
        data-tl-last={showRail && slotMeta?.tlLast ? 'true' : undefined}
        data-slot-anchor={slotMeta?.isAnchor || undefined}
        data-slot-flash={flashSlotId === t.id || undefined}
      >
        {showRail && (
          <div className="gt-tl-gutter" data-phase={timelineWin.phase}>
            <button
              type="button"
              className="gt-time-rail"
              data-clock="true"
              data-dev-plan={import.meta.env.DEV && !t.backlog && !t.missingTime && (!t.repeat || t.repeat === 'none') || undefined}
              data-set="true"
              data-phase={timelineWin.phase}
              title={[when, clockTitle].filter(Boolean).join(' · ')}
              aria-label={'计划时间 ' + t.name}
              aria-description={clockTitle}
              onClick={() => arrange([t.id])} data-tool="state"
            >
              <strong className="gt-rail-start">{timelineWin.startLabel}</strong>
              {timelineWin.endLabel && <span className="gt-rail-end">{timelineWin.endLabel}</span>}
            </button>
            <span className="gt-tl-axis" aria-hidden="true">
              <i className="gt-rail-dot" />
            </span>
          </div>
        )}
        <div
          onClickCapture={guardClick}
          onPointerDown={beginDrag}
          onKeyDown={(e) => {
            if (editing || e.nativeEvent.isComposing) return;
            if (e.key === 'F2') {
              e.preventDefault();
              setEditing(key);
              return;
            }
            if (e.altKey && !e.ctrlKey && !e.metaKey) {
              if (e.key === 'ArrowUp' && siblingIndex > 0) {
                e.preventDefault();
                move(t.id, 'before', siblings[siblingIndex - 1].id);
              } else if (e.key === 'ArrowDown' && siblingIndex >= 0 && siblingIndex < siblings.length - 1) {
                e.preventDefault();
                move(t.id, 'after', siblings[siblingIndex + 1].id);
              } else if (e.key === 'ArrowRight' && siblingIndex > 0) {
                e.preventDefault();
                move(t.id, 'inside', siblings[siblingIndex - 1].id);
              } else if (e.key === 'ArrowLeft' && t.parentId) {
                const parent = tasks.find((x) => x.id === t.parentId);
                if (parent) {
                  e.preventDefault();
                  move(t.id, 'after', parent.id);
                }
              }
            }
          }}
          onClick={(e) => {
            if (inMultiSelect) {
              if (!(e.target as Element).closest('button,input,textarea,.gt-grip')) toggleMultiNode(t.id);
              return;
            }
            if (!(e.target as Element).closest('button,input,textarea,.gt-grip') && !timeline.current?.bind(t)) pick();
          }}
          className={
            'gt-item' +
            (t.backlog ? ' gt-ghost' : selected ? ' gt-selected' : '') +
            (!pool && overdue.has(t.id) ? ' gt-carried' : '') +
            (showRail ? ' gt-timed-card' : '') +
            (isLiveAnchor ? ' gt-slot-active' : isNextAnchor ? ' gt-slot-next' : '') +
            (searchMatch ? ' gt-search-hit' : '') +
            (highlightedId === t.id ? ' gt-highlighted' : '') +
            (inMultiSelect ? ' gt-copy-mode' : '') +
            (isMultiPicked ? ' gt-copy-picked' : '')
          }
          style={
            isLiveAnchor && slotMeta?.progress !== undefined
              ? ({ '--slot-progress': `${Math.round(slotMeta.progress * 100)}%` } as React.CSSProperties)
              : undefined
          } data-tool="command"
        >
          <div
            className="gt-head"
            data-assistant-unread={unread.has(t.id) || undefined}
            data-active={current || undefined}
            onContextMenu={(e) => {
              if ((e.target as Element).closest('.gt-rename')) return;
              if (e.currentTarget.closest('.dragging')) {
                e.preventDefault();
                return;
              }
              e.preventDefault();
              setPopup({
                mode: 'more',

                id: t.id,
                root,
                pool,
                anchor: e.currentTarget.querySelector('button.gt-more')!,
              });
            }}
          >
            <span className="gt-grip" title="拖动整棵子树">
              <GripVertical size={14} />
            </span>
            {children.length > 0 ? (
              <button
                className="gt-icon"
                aria-label={folded ? '展开' : '收起'}
                aria-expanded={!folded}
                onClick={() => {
                  setFoldOverrides(prev => { const next = new Map(prev); next.delete(t.id); return next; });
                  patch(t.id, { folded: !folded });
                }} data-tool="command"
              >
                {folded ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              </button>
            ) : (
              <span className="gt-indent" />
            )}
            {!inMultiSelect && batchMode && !pool && overdue.has(t.id) && (
              <input
                type="checkbox"
                className="gt-pick"
                aria-label={'选择 ' + t.name}
                checked={review.includes(t.id)}
                onChange={e =>
                  setReview(e.target.checked ? [...review, t.id] : review.filter(id => id !== t.id))
                } data-tool="settings"
              />
            )}
            {inMultiSelect ? (
              <button
                type="button"
                role="checkbox"
                aria-checked={isMultiPicked}
                aria-label={'多选 ' + t.name}
                className="gt-cbox-btn"
                data-state={isMultiPicked ? 'checked' : 'unchecked'}
                onClick={() => toggleMultiNode(t.id)}
                data-tool="settings"
              >
                <span className="gt-cbox" data-state={isMultiPicked ? 'checked' : 'unchecked'} aria-hidden="true">
                  {isMultiPicked ? <Check size={12} strokeWidth={3} /> : null}
                </span>
              </button>
            ) : pool ? (
              <input
                type="checkbox"
                aria-label={'批量选择 ' + t.name}
                checked={checked.includes(t.id)}
                onChange={(e) =>
                  setChecked(e.target.checked ? [...checked, t.id] : checked.filter((id) => id !== t.id))
                } data-tool="settings"
              />
            ) : (
              !t.backlog && (
                <button
                  className={'gt-check' + (poppedId === t.id ? ' is-popping' : '')}
                  title={occurrence !== undefined ? (t.done ? '撤销本次完成' : '仅完成本次') + ' · ' + when : '整组完成后自动归档，可在「已归档」恢复'}
                  aria-label={(occurrence !== undefined && t.done ? '撤销本次完成 ' : '标记完成 ') + t.name}
                  aria-pressed={t.done}
                  disabled={t.repeatUntil !== undefined || (t.done && !t.undo && children.some((c) => !c.backlog))}
                  onClick={() => triggerComplete(t, selected)} data-tool="state"
                >
                  {t.done && <Check size={12} />}
                </button>
              )
            )}
            {isLiveAnchor && <span className="gt-slot-pill is-live">当前时段</span>}
            {isNextAnchor && <span className="gt-slot-pill is-next">下一时段</span>}
            {occurrence !== undefined && t.repeat && !pool && (
              <button className="gt-plan-hint" title={when + ' · 点击编辑重复日程'} onClick={() => arrange([t.id])} data-tool="command">
                {t.repeatUntil !== undefined ? '已结束重复' : '↻ ' + periods[t.repeat] + (t.done ? ' · 本次完成' : '')}
              </button>
            )}
            {unread.has(t.id) && <button className="gt-icon gt-bot-badge" title="查看助手变动" aria-label={'查看助手变动 ' + t.name}
              onClick={() => onHistory(t.id)} data-tool="command"><Bot size={14} /></button>}
            {t.missingTime && <button className="gt-plan-hint" title="已请求助手补齐，也可以自己安排" onClick={() => arrange([t.id])} data-tool="command">待补时间</button>}
            {t.backlog && !pool && <button className="gt-plan-hint" title="打开时间表安排目标" onClick={() => arrange([t.id])} data-tool="command">待排期</button>}
            {progress.has(t.id) && <small title="已完成步骤 / 全部步骤">{progress.get(t.id)}</small>}
            <div className="gt-name">
              {editing === key ? (
                <div className="gt-rename-wrap">
                  {noteText && <div className="gt-rename-note" onMouseDown={e => e.preventDefault()} data-tool="command">
                    <strong>内容在备注中，可输入简化标题</strong>
                    <div>{noteText}</div>
                  </div>}
                  <textarea
                    ref={renameRef}
                    rows={1}
                    className="gt-rename"
                    aria-label="目标名称"
                    placeholder={noteText ? '输入简化标题' : undefined}
                    defaultValue={t.name}
                    autoFocus
                    maxLength={500}
                    onFocus={(e) => e.currentTarget.select()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        e.preventDefault();
                        finishRename(t, false);
                      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.stopPropagation();
                        e.preventDefault();
                        finishRename(t, true, e.currentTarget.value);
                      }
                    }}
                    onBlur={(e) => finishRename(t, true, e.currentTarget.value)} data-tool="draft"
                  />
                  <button
                    type="button"
                    className="gt-icon gt-rename-btn is-save"
                    aria-label="保存名称"
                    title="保存 (Ctrl+Enter)"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => finishRename(t, true)} data-tool="command"
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    className="gt-icon gt-rename-btn"
                    aria-label="取消重命名"
                    title="取消 (Esc)"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => finishRename(t, false)} data-tool="command"
                  >
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    className={'gt-label' + (t.done ? ' gt-done' : '')}
                    onMouseEnter={(e) =>
                      showPreview(
                        e.currentTarget,
                        [
                          t.name,
                          when || clockTitle,
                          notePreview,
                          draft ? '有拆解草稿' : '',
                          locked && !t.backlog ? '本轮目标可在计时器旁调整' : '',
                        ]
                          .filter(Boolean)
                          .join('\n'),
                        noteText ? noteTarget(e.currentTarget) : undefined,
                      )
                    }
                    onMouseLeave={leavePreview}
                    onClick={() => {
                      hidePreview();
                      if (inMultiSelect) {
                        toggleMultiNode(t.id);
                        return;
                      }
                      if (!timeline.current?.bind(t)) setEditing(key);
                    }} data-tool="command"
                  >
                    {ordered && <small>{index + 1}. </small>}
                    {isSearching ? renderHighlighted(t.name, searchResult.words) : t.name}
                  </button>
                  {
                    <button
                      className="gt-icon gt-pencil"
                      aria-label={'重命名 ' + t.name}
                      title="重命名"
                      onClick={() => setEditing(key)} data-tool="state"
                    >
                      <Pencil size={13} />
                    </button>
                  }
                </>
              )}
            </div>
            {
              <>
                {!t.backlog && (
                  <button
                    className="gt-icon gt-focus"
                    aria-pressed={selected}
                    title={selected ? '移出本轮，保留待办' : '加入本轮专注'}
                    aria-label={(selected ? '取消专注选择 ' : '加入专注 ') + t.name}
                    disabled={busyRound || (!selected && (!eligible.has(t.id) || roundMembers.length >= 32))}
                    onClick={() => void changeRoundTask(t, selected ? 'remove' : 'add')} data-tool="state"
                  >
                    <Target size={16} />
                  </button>
                )}
                <div className="gt-quick">
                  {!pool && overdue.has(t.id) && (
                    <button
                      type="button"
                      className="gt-daychip"
                      title={'原定 ' + day + ' · 已自动顺延到今天，点击改期'}
                      aria-label={'原定 ' + day + '，安排日期'}
                      onClick={e => show('day', e.currentTarget)} data-tool="command"
                    >
                      {overdueLabel(day!, today)}<ChevronDown size={11} />
                    </button>
                  )}
                  {!when && day && !!t.parentId && (
                    <small data-overdue={isOverdue || undefined}>
                      {day < today ? overdueLabel(day, today) : day === today ? '今天' : day}
                    </small>
                  )}
                  {(() => {
                    const secs = liveGoalTotals?.get(t.id) ?? s?.totals?.get(t.id) ?? 0;
                    const isLive = Boolean(activeRoundGoalIds?.has(t.id));
                    if (secs <= 0 && !isLive) return null;
                    const compact = formatFocusCompact(secs) || '计时中';
                    const verbose = secs > 0 ? formatFocusVerbose(secs) : '本轮计时中';
                    const prefix = t.parentId ? '贡献' : '投入';
                    return (
                      <button
                        type="button"
                        className="gt-icon gt-focus-pill"
                        data-set="true"
                        data-live={isLive ? 'true' : undefined}
                        title={`${prefix} ${verbose}${isLive ? ' · 本轮实时计算中' : ''} · 点击查看专注历史`}
                        aria-label={`${t.name} ${prefix} ${verbose}`}
                        onClick={() => onHistory(root)} data-tool="command"
                      >
                        <Clock3 size={13} />
                        <span>{isLive ? `专注中 ${compact}` : compact}</span>
                      </button>
                    );
                  })()}
                  {hasExpectation && (
                    <button
                      type="button"
                      className="gt-icon gt-expect"
                      data-set="true"
                      data-tour={first ? 'goal-expect' : undefined}
                      title={expectationLabel ? expectationLabel + ' · 点击查看' : '预期应用与网站'}
                      aria-label={'查看预期 ' + t.name}
                      aria-expanded={!!current && popup.mode === 'expect'}
                      onClick={(e) => show('expect', e.currentTarget)} data-tool="command"
                    >
                      <Monitor size={15} />
                      <span>预期</span>
                    </button>
                  )}
                  <button
                    className="gt-icon"
                    title="复制"
                    aria-label={'复制 ' + t.name}
                    onClick={(e) => show('copy', e.currentTarget)} data-tool="command"
                  >
                    <Copy size={15} />
                  </button>
                  {!showRail && (
                    <button
                      className="gt-icon"
                      data-clock="true"
              data-dev-plan={import.meta.env.DEV && !t.backlog && !t.missingTime && (!t.repeat || t.repeat === 'none') || undefined}
                      data-pending={needsTime(t)}
                      title={[isOverdue && day ? '原定 ' + day : '', when, clockTitle].filter(Boolean).join(' · ')}
                      aria-label={'计划时间 ' + t.name}
                      aria-description={clockTitle}
                      data-set={!!when}
                      onClick={() => arrange([t.id])} data-tool="state"
                    >
                      {t.plan === 'pending' ? (
                        <ClockAlert size={16} />
                      ) : t.plan === 'unscheduled' ? (
                        <ClockArrowUp size={16} />
                      ) : when ? (
                        <Clock3 size={16} />
                      ) : (
                        <ClockFading size={16} />
                      )}
                      <span data-overdue={isOverdue || undefined}>
                        {when || (needsTime(t) ? '待排期' : '安排时间')}
                      </span>
                    </button>
                  )}
                  <button
                    className="gt-icon gt-split"
                    data-tour={first ? 'goal-real-split' : undefined}
                    title={
                      draft
                        ? '继续拆解 · ' + (draftCount ? draftCount + ' 项草稿' : '顺序草稿')
                        : '拆解子任务'
                    }
                    data-draft={!!draft}
                    aria-description={draft ? '有拆解草稿' : undefined}
                    aria-label={'拆解任务 ' + t.name}
                    onClick={(e) => show('split', e.currentTarget)} data-tool="state"
                  >
                    <Scissors size={14} /><span>拆解</span>
                    {draft && <small className="gt-badge">{draftCount || '•'}</small>}
                  </button>
                  <button
                    className="gt-icon"
                    title={noteText || t.collabNotes?.length ? undefined : '备注'}
                    onMouseEnter={(e) => {
                      const latestCollab = t.collabNotes?.at(-1);
                      const latestCollabBody = latestCollab
                        ? latestCollab.text || (latestCollab.attachments?.length ? `[附件 ${latestCollab.attachments.length} 项]` : '')
                        : '';
                      const previewText = latestCollab
                        ? `${latestCollab.actor}：${latestCollabBody}`
                        : noteText;
                      if (previewText) showPreview(e.currentTarget, previewText.slice(0, 140));
                    }}
                    onMouseLeave={hidePreview}
                    data-dev-note={import.meta.env.DEV || undefined}
                    aria-label={'备注 ' + t.name}
                    data-set={!!t.note || !!t.collabNotes?.length}
                    data-draft={noteDraft !== undefined}
                    aria-description={
                      noteDraft !== undefined
                        ? '有备注草稿'
                        : (t.note ? 1 : 0) + (t.collabNotes?.length ?? 0) > 0
                          ? `共 ${(t.note ? 1 : 0) + (t.collabNotes?.length ?? 0)} 条备注`
                          : undefined
                    }
                    onClick={(e) => {
                      setEditingNote(null);
                      show('note', e.currentTarget);
                    }} data-tool="notes"
                  >
                    {noteDraft !== undefined ? (
                      <NotebookPen size={16} />
                    ) : t.note || t.collabNotes?.length ? (
                      <FileText size={16} />
                    ) : (
                      <StickyNote size={15} />
                    )}
                    <span>备注</span>
                    {((t.note ? 1 : 0) + (t.collabNotes?.length ?? 0)) > 0 && (
                      <small className="gt-badge">{(t.note ? 1 : 0) + (t.collabNotes?.length ?? 0)}</small>
                    )}
                  </button>
                  <AttachmentButton
                    goalId={root}
                    name={t.name}
                    child={!!t.parentId}
                    active={!!current && popup.mode === 'attachments'}
                    onClick={(e) => show('attachments', e.currentTarget)}
                  />
                </div>
                {pool && !needsTime(t) && (
                  <button className="gt-activate" onClick={() => move(t.id, 'active')} data-tool="command">
                    生效
                  </button>
                )}
                <button
                  className="gt-icon gt-more"
                  data-tour={first ? 'goal-more' : undefined}
                  title="更多操作"
                  aria-label={'更多操作 ' + t.name}
                  aria-expanded={!!current && popup.mode === 'more'}
                  onClick={(e) => show('more', e.currentTarget)} data-tool="command"
                >
                  <MoreHorizontal size={17} />
                </button>
              </>
            }
          </div>
          {searchMatch?.snippet && (
            <div className="gt-search-snippet">
              {searchMatch.snippetLabel && <b>{searchMatch.snippetLabel}：</b>}
              <span>{renderHighlighted(searchMatch.snippet, searchResult.words)}</span>
            </div>
          )}
        </div>
        {!folded && children.length > 0 && (
          <div className="gt-children">
            {children.map((c, i) => groupDone && c.done ? null : row(c, root, pool, i, t.ordered))}
            {groupDone && completedGroup(children.flatMap((c, i) =>
              c.done ? [row(c, root, pool, i, t.ordered)] : []), isSearching)}
          </div>
        )}
      </div>
    );
  }
  return (
    <div
      {...regionLook}
      className="gt-board"
      data-dev-view={import.meta.env.DEV ? view : undefined}
      onPointerDownCapture={e => { if (!preview.current?.contains(e.target as Node)) hidePreview(); }}
      onScrollCapture={hidePreview}
    >
      <div ref={preview} className="gt-preview" popover="manual" role={hover?.note ? 'group' : 'tooltip'}
        onMouseEnter={() => window.clearTimeout(delay.current)}
        onMouseLeave={leavePreview}>
        <div>{hover?.text}</div>
        {hover?.note && <button type="button" onClick={() => {
          hidePreview();
          if (hover.note?.anchor.isConnected) setPopup(hover.note);
        }} data-tool="command">在备注中查看更多<span aria-hidden="true"> →</span></button>}
      </div>
      {failed && <small role="alert">本地草稿存储异常，请先保存内容再离开。</small>}
      <div className="gt-drag-hint" aria-hidden="true" />

      {scheduleHost &&
        createPortal(
          <>
            <div className="sc-switch" role="group" aria-label="左侧视图">
              <button data-show-focus aria-pressed={!showCalendar} onClick={() => setShowCalendar(false)} data-tool="command">
                <Target size={15} />
                专注
              </button>
              <button
                className="schedule-tab"
                aria-pressed={showCalendar}
                onClick={() => setShowCalendar(true)} data-tool="command"
              >
                <CalendarDays size={15} />
                时间表
              </button>
            </div>
            <div className="sc-content" hidden={!showCalendar}>
              <GoalSchedule
                ref={showCalendar ? timeline : undefined}
                visible={showCalendar}
                assign={async (id, patch) => dispatch({ type: 'tree', op: 'edit', ids: [id], patch })}
                endSeries={async id => {
                  const ok = await dispatch({ type:'tree', op:'edit', ids:[id], patch:{repeatUntil: Date.now()} });
                  if (ok) setSchedule(prev => prev === schedule ? [] : prev);
                  return ok;
                }}
                selection={schedule}
                tasks={tasks}
                selected={planning}
                select={(id) => setSchedule(id ? [id] : [])}
                close={() => setShowCalendar(false)}
                save={async (patch) => {
                  const ok = await dispatch({
                    type: 'tree',
                    op: 'edit',
                    ids: planning.map((t) => t.id),
                    patch,
                  });
                  if (ok) {
                    setChecked([]);
                    setMultiPicked([]);
                    setMultiSelectMode(false);
                    setSchedule((prev) => (prev === schedule ? [] : prev));
                  }
                  return ok;
                }}
                saveBatch={async (edits) => {
                  const ok = await dispatch({
                    type: 'tree',
                    op: 'batchEdit',
                    edits,
                  });
                  if (ok) {
                    setChecked([]);
                    setMultiPicked([]);
                    setMultiSelectMode(false);
                    setSchedule((prev) => (prev === schedule ? [] : prev));
                  }
                  return ok;
                }}
              />
            </div>
          </>,
          scheduleHost,
        )}
      {popup && target && (
        <GoalPopover
          key={popup.mode + target?.id}
          anchor={popup.anchor}
          close={close}
          menu={popup.mode === 'more' || popup.mode === 'copy'}
          wide={popup.mode === 'attachments' || popup.mode === 'note'}
          expandable={popup.mode === 'split'}
          showClose={popup.mode !== 'expect'}
          title={
            {
              more: '目标操作',
              attachments: target.parentId ? '所属目标附件' : '附件',
              copy: '复制',
              split: '拆解任务',
              day: '安排日期',
              note: '备注',
              expect: '预期应用与网站',
            }[popup.mode]
          }
          subtitle={target?.name}
        >
          {popup.mode === 'copy' ? (
            <GoalCopy key={target.id} target={target} tasks={tasks} root={popup.root} childrenByParent={childrenByParent} />
            ) : popup.mode === 'attachments' ? (
              <GoalAttachments key={popup.root} peers={attachmentPeers} goalId={popup.root} />
            ) : popup.mode === 'day' ? (
              <DayMenu today={today} current={days.get(target.id)} busy={busyDay}
                apply={(day, reason) => void processDay([target.id], day, reason)} />
            ) : popup.mode === 'split' ? (
              <SplitDraft parent={target} drafts={drafts} goals={goals} close={close} />
            ) : popup.mode === 'expect' ? (
              <GoalExpectationDetails
                task={target}
                goal={s.goals.find(g => g.id === popup.root)}
                peers={goalPeers}
                credentials={goalCredentials}
              />
            ) : popup.mode === 'more' ? (() => {
              const targetSiblings = target.parentId
                ? (childrenByParent.get(target.parentId) ?? [])
                : (popup.pool ? poolRoots : roots);
              const targetIdx = targetSiblings.findIndex((item) => item.id === target.id);
              return (
              <>
                <button
                  data-tour="goal-real-history"
                  onClick={() => {
                    close();
                    onHistory(popup.root);
                  }} data-tool="command"
                >
                  <History />
                  历史
                  {(() => {
                    const secs = liveGoalTotals?.get(target.id) ?? s.totals?.get(target.id) ?? 0;
                    if (secs <= 0) return null;
                    return (
                      <small>
                        {target.parentId ? '贡献' : '投入'} {formatFocusVerbose(secs)}
                      </small>
                    );
                  })()}
                </button>
                <button
                  data-tour="goal-expect-open"
                  onClick={() => {
                    const badge = popup.anchor.closest('.gt-item')?.querySelector<HTMLElement>('.gt-expect');
                    setPopup({ ...popup, mode: 'expect', anchor: badge ?? popup.anchor });
                  }} data-tool="command"
                >
                  <Monitor />
                  预期应用与网站
                </button>
                {!target.parentId && !target.backlog && !target.done && !repeats(target) && (
                  <button aria-label="安排日期" onClick={() => setPopup(prev => prev ? { ...prev, mode: 'day' } : prev)} data-tool="command">
                    <CalendarDays />安排日期
                    <small>{later.has(target.id) ? days.get(target.id) : overdue.has(target.id) ? overdueLabel(days.get(target.id)!, today) : ''}</small>
                  </button>
                )}
                {targetIdx > 0 && (
                  <button
                    onClick={() => {
                      move(target.id, 'before', targetSiblings[targetIdx - 1].id);
                      close();
                    }} data-tool="command"
                  >
                    <ArrowUp />
                    上移
                  </button>
                )}
                {targetIdx >= 0 && targetIdx < targetSiblings.length - 1 && (
                  <button
                    onClick={() => {
                      move(target.id, 'after', targetSiblings[targetIdx + 1].id);
                      close();
                    }} data-tool="command"
                  >
                    <ArrowDown />
                    下移
                  </button>
                )}
                {target.parentId && (
                  <button
                    onClick={() => {
                      move(target.id, 'active');
                      close();
                    }} data-tool="command"
                  >
                    <CornerLeftUp />
                    移到顶层
                  </button>
                )}
                {(!popup.pool || target.parentId || target.linked) && (
                  <button
                    onClick={() => {
                      move(target.id, 'backlog');
                      setView('waiting');
                      close();
                    }} data-tool="command"
                  >
                    <Inbox />
                    {popup.pool ? '解除关联' : '移回待安排'}
                  </button>
                )}
                <button
                  className="gt-delete"
                  onClick={() => {
                    close();
                    onRemove(target.id);
                  }} data-tool="command"
                >
                  <Trash2 />
                  删除
                </button>
              </>
              );
            })() : (
              popup.mode === 'note' && (() => {
                const legacyNote = target.note?.trim() ? target.note : '';
                const entries = [
                  ...(legacyNote
                    ? [{ id: '__legacy__', actor: '我', text: legacyNote, at: target.createdAt, legacy: true as const, attachments: undefined as GoalNoteAttachment[] | undefined }]
                    : []),
                  ...(target.collabNotes ?? []).map((entry) => {
                    let label = entry.actor;
                    if (entry.actorId) {
                      try {
                        const alias = preferences.getItem('agent-alias:' + entry.actorId);
                        if (alias) label = alias;
                      } catch { /* ignore */ }
                    }
                    return {
                      id: entry.id,
                      actor: label,
                      text: entry.text,
                      at: entry.at,
                      legacy: false as const,
                      attachments: entry.attachments,
                    };
                  }),
                ];

                const buildUploadInputs = (staged: StagedAttachmentItem[]): UploadGoalAttachmentInput[] =>
                  staged.map((item) =>
                    item.nativeClipboard
                      ? { nativeClipboard: true, name: item.name, source: 'paste' }
                      : { file: item.file!, source: item.source, name: item.name },
                  );

                const submitNewNote = async () => {
                  const text = normalizeExtractedPlainText(noteDraftText).trim();
                  if ((!text && noteStaged.length === 0) || noteBusy) return;
                  const positions = noteEditorRef.current!.positions();
                  setNoteBusy(true);
                  setNoteError('');
                  try {
                    let uploadedNotes: GoalNoteAttachment[] = [];
                    if (noteStaged.length > 0) {
                      if (!library?.goalAttachments) {
                        const msg = '当前环境不支持上传附件，请在桌面端添加。';
                        setNoteError(msg);
                        onNotify?.('crimson', '无法上传附件', msg);
                        return;
                      }
                      const result = await uploadGoalAttachmentFiles({
                        api: library,
                        goalId: popup.root,
                        files: buildUploadInputs(noteStaged),
                        onUploaded: (item, index) => positions.set(item.id, positions.get(noteStaged[index].id) ?? []),
                        simulated: simulatedAttachments,
                        notify: true,
                      });
                      if (result.uploaded.length === 0 && result.failed.length > 0) {
                        const detail = result.failed.map((f) => `${f.name}（${f.error}）`).join('；');
                        if (activeNote.current === target.id) setNoteError(`附件上传失败，备注未保存：${detail}`);
                        onNotify?.('crimson', '附件上传失败，备注未保存', detail);
                        return;
                      }
                      uploadedNotes = result.uploaded.map((item) => ({
                        id: item.id,
                        name: item.name,
                        kind: item.kind,
                        offsets: positions.get(item.id),
                      }));
                      if (result.failed.length > 0) {
                        const detail = result.failed.map((f) => `${f.name}（${f.error}）`).join('；');
                        onNotify?.('crimson', '备注已添加，部分附件上传失败', detail);
                      }
                    }
                    const ok = await dispatch({
                      type: 'tree',
                      op: 'collabNote',
                      id: target.id,
                      text,
                      ...(uploadedNotes.length > 0 ? { attachments: uploadedNotes } : {}),
                    });
                    if (ok) {
                      notes.delete(target.id);
                      if (activeNote.current !== target.id) return;
                      setNoteDraftText('');
                      setNoteStaged([]);
                      setNoteError('');
                      noteEditorRef.current?.clear();
                    }
                  } finally {
                    setNoteBusy(false);
                  }
                };

                const submitEditNote = async (entry: (typeof entries)[number]) => {
                  if (!editingNote || noteBusy) return;
                  const nextText = normalizeExtractedPlainText(editingNote.text).trim();
                  const positions = editEditorRef.current!.positions();
                  const keptExisting = editingNote.existingAttachments.map(item => ({ ...item, offsets: positions.get(item.id) }));
                  const staged = editingNote.stagedAttachments;
                  if (!nextText && keptExisting.length === 0 && staged.length === 0) return;
                  setNoteBusy(true);
                  setEditingNote((prev) => (prev ? { ...prev, error: '' } : prev));
                  try {
                    let uploadedNotes: GoalNoteAttachment[] = [];
                    if (staged.length > 0) {
                      if (!library?.goalAttachments) {
                        const msg = '当前环境不支持上传附件，请在桌面端添加。';
                        setEditingNote((prev) => (prev ? { ...prev, error: msg } : prev));
                        onNotify?.('crimson', '无法上传附件', msg);
                        return;
                      }
                      const result = await uploadGoalAttachmentFiles({
                        api: library,
                        goalId: popup.root,
                        files: buildUploadInputs(staged),
                        onUploaded: (item, index) => positions.set(item.id, positions.get(staged[index].id) ?? []),
                        simulated: simulatedAttachments,
                        notify: true,
                      });
                      if (result.uploaded.length === 0 && result.failed.length > 0) {
                        const detail = result.failed.map((f) => `${f.name}（${f.error}）`).join('；');
                        if (activeNote.current === target.id) setEditingNote((prev) => (prev ? { ...prev, error: `附件上传失败，备注未保存：${detail}` } : prev));
                        onNotify?.('crimson', '附件上传失败，备注未保存', detail);
                        return;
                      }
                      uploadedNotes = result.uploaded.map((item) => ({
                        id: item.id,
                        name: item.name,
                        kind: item.kind,
                        offsets: positions.get(item.id),
                      }));
                      if (result.failed.length > 0) {
                        const detail = result.failed.map((f) => `${f.name}（${f.error}）`).join('；');
                        onNotify?.('crimson', '备注已保存，部分附件上传失败', detail);
                      }
                    }
                    const combinedMap = new Map<string, GoalNoteAttachment>();
                    for (const att of [...keptExisting, ...uploadedNotes]) {
                      if (!combinedMap.has(att.id)) combinedMap.set(att.id, att);
                    }
                    const finalAttachments = [...combinedMap.values()];
                    const ok = entry.legacy
                      ? finalAttachments.length > 0
                        ? await dispatch({
                            type: 'tree',
                            op: 'collabNote',
                            id: target.id,
                            text: nextText,
                            attachments: finalAttachments,
                            clearLegacyNote: true,
                          })
                        : await dispatch({ type: 'tree', op: 'edit', ids: [target.id], patch: { note: nextText } })
                      : await dispatch({
                          type: 'tree',
                          op: 'editCollabNote',
                          id: target.id,
                          noteId: entry.id,
                          text: nextText,
                          attachments: finalAttachments,
                        });
                    if (ok && activeNote.current === target.id) setEditingNote(null);
                  } finally {
                    setNoteBusy(false);
                  }
                };

                const canSubmitNew = !noteBusy && (!!normalizeExtractedPlainText(noteDraftText).trim() || noteStaged.length > 0);
                const hasNewDraft = notes.has(target.id) || noteDraftText.length > 0 || noteStaged.length > 0;

                return (
                  <div style={{ display: 'grid', gap: '10px' }}>
                    {!!entries.length && (
                      <div style={{ maxHeight: '220px', overflowY: 'auto', display: 'grid', gap: '6px' }}>
                        {entries.map((entry) => {
                          const isEditing = editingNote?.id === entry.id;
                          const canSaveEdit = Boolean(
                            isEditing &&
                              !noteBusy &&
                              (normalizeExtractedPlainText(editingNote.text).trim() ||
                                editingNote.existingAttachments.length > 0 ||
                                editingNote.stagedAttachments.length > 0),
                          );
                          return (
                            <div key={entry.id} style={{ fontSize: '12px', padding: '7px 9px', borderRadius: '6px', background: 'rgba(128,128,128,0.1)' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', opacity: 0.78, marginBottom: '4px' }}>
                                <span>
                                  <strong>{entry.actor}</strong>
                                  {' · '}
                                  {entry.legacy ? '原有备注' : goalNoteFormatter.format(entry.at)}
                                </span>
                                {!isEditing && (
                                  <span style={{ display: 'inline-flex', gap: '6px' }}>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      style={{ padding: '1px 6px', fontSize: '11px' }}
                                      disabled={noteBusy}
                                      onClick={() =>
                                        setEditingNote({
                                          id: entry.id,
                                          text: entry.text,
                                          legacy: entry.legacy,
                                          existingAttachments: entry.attachments ? [...entry.attachments] : [],
                                          stagedAttachments: [],
                                          error: '',
                                        })
                                      }
                                      data-tool="command"
                                    >
                                      编辑
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      style={{ padding: '1px 6px', fontSize: '11px' }}
                                      disabled={noteBusy}
                                      onClick={async () => {
                                        setNoteBusy(true);
                                        try {
                                          if (entry.legacy) {
                                            await dispatch({ type: 'tree', op: 'edit', ids: [target.id], patch: { note: undefined } });
                                          } else {
                                            await dispatch({ type: 'tree', op: 'deleteCollabNote', id: target.id, noteId: entry.id });
                                          }
                                        } finally {
                                          setNoteBusy(false);
                                        }
                                      }}
                                      data-tool="command"
                                    >
                                      删除
                                    </button>
                                  </span>
                                )}
                              </div>
                              {isEditing ? (
                                <form
                                  style={{ display: 'grid', gap: '6px' }}
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    void submitEditNote(entry);
                                  }}
                                >
                                  <InlineAttachmentEditor
                                    key={`edit-note-${entry.id}`}
                                    variant="note"
                                    submitMode="mod-enter"
                                    maxLength={goalNoteLimit}
                                    ariaLabel="编辑备注"
                                    placeholder="编辑备注，可粘贴、拖入或上传附件…（Ctrl+Enter 保存）"
                                    value={editingNote.text}
                                    disabled={noteBusy}
                                    dataTool="draft"
                                    autoFocus
                                    ref={editEditorRef}
                                    existingAttachments={editingNote.existingAttachments}
                                    scope={goals.composer}
                                    goalId={popup.root}
                                    onExistingAttachmentsChange={(items) =>
                                      setEditingNote((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              existingAttachments: items,
                                              error: '',
                                            }
                                          : prev,
                                      )
                                    }
                                    stagedAttachments={editingNote.stagedAttachments}
                                    onStagedAttachmentsChange={(next) =>
                                      setEditingNote((prev) =>
                                        prev ? { ...prev, stagedAttachments: next, error: '' } : prev,
                                      )
                                    }
                                    onChange={(nextText) =>
                                      setEditingNote((prev) => (prev ? { ...prev, text: nextText, error: '' } : prev))
                                    }
                                    onSubmit={() => {
                                      void submitEditNote(entry);
                                    }}
                                    onError={(msg) =>
                                      setEditingNote((prev) => (prev ? { ...prev, error: msg } : prev))
                                    }
                                  />
                                  {editingNote.error && (
                                    <small className="gt-note-error" role="alert">
                                      {editingNote.error}
                                    </small>
                                  )}
                                  <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                                    <button type="button" className="btn btn-sm" disabled={noteBusy} onClick={() => setEditingNote(null)} data-tool="command">取消</button>
                                    <button type="submit" className="btn btn-primary btn-sm" disabled={!canSaveEdit} data-tool="command">保存</button>
                                  </div>
                                </form>
                              ) : (
                                <>
                                  <div className="gt-note-text">
                                    <ComposerContextActions.Provider value={{
                                      disabled: noteBusy,
                                      preview: item => { if ('kind' in item) setPreviewNote(item); },
                                    }}>
                                      {inlineParts(entry.text, entry.attachments ?? []).map((att, index) => typeof att === 'string' ? att : (
                                        <span className="iae-inline-chip gt-note-att-pill" key={index}>
                                          <ComposerContextReferenceChip item={att} />
                                        </span>
                                      ))}
                                    </ComposerContextActions.Provider>
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <form
                      className="gt-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitNewNote();
                      }}
                    >
                      {previewNote && <AttachmentFilePreview item={previewNote} goalId={popup.root} close={() => setPreviewNote(undefined)} />}
                      {noteOwner === target.id && <InlineAttachmentEditor
                        ref={noteEditorRef}
                        scope={goals.composer}
                        draftKey={composerKey(goals.composer, 'note/' + target.id)}
                        autoFocus
                        key={`new-note-${target.id}`}
                        variant="note"
                        submitMode="mod-enter"
                        maxLength={goalNoteLimit}
                        ariaLabel="备注"
                        placeholder="写下备注、进展或给助手的说明，可粘贴/拖入附件…（Ctrl+Enter 添加）"
                        value={noteDraftText}
                        disabled={noteBusy}
                        dataTool="draft"
                        stagedAttachments={noteStaged}
                        onStagedAttachmentsChange={(next) => {
                          setNoteStaged(next);
                          if (noteError) setNoteError('');
                        }}
                        onChange={(nextText) => {
                          setNoteDraftText(nextText);
                          if (noteError) setNoteError('');
                          if (!nextText) notes.delete(target.id);
                          else notes.set(target.id, nextText);
                        }}
                        onSubmit={() => {
                          void submitNewNote();
                        }}
                        onError={(msg) => setNoteError(msg)}
                      />}
                      {noteError && (
                        <small className="gt-note-error" role="alert">
                          {noteError}
                        </small>
                      )}
                      <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', width: '100%' }}>
                        {hasNewDraft && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ marginLeft: 0 }}
                            disabled={noteBusy}
                            onClick={() => {
                              noteEditorRef.current?.clear();
                              notes.delete(target.id);
                              setNoteDraftText('');
                              setNoteStaged([]);
                              setNoteError('');
                              close();
                            }}
                            data-tool="command"
                          >
                            放弃草稿
                          </button>
                        )}
                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          style={{ marginLeft: 0 }}
                          disabled={!canSubmitNew}
                          data-tool="command"
                        >
                          {noteBusy ? '添加中…' : '添加备注'}
                        </button>
                      </div>
                    </form>
                  </div>
                );
              })()
            )}
          {popup.mode !== 'more' && popup.mode !== 'copy' && goals.error && (
            <small role="alert">{goals.error}</small>
          )}
        </GoalPopover>
      )}
      <div
        className="gt-views"
        role="group"
        aria-label="目标视图"
        onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
          const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (idx < 0) return;
          e.preventDefault();
          const nextIdx =
            e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? buttons.length - 1
                : (idx + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
          buttons[nextIdx]?.click();
          buttons[nextIdx]?.focus();
        }}
      >
        {([
          ['today', '今日', todayTabCount],
          ['later', '以后', futureTabCount],
          ['round', '本轮', roundMembers.length],
          ['waiting', '待安排', waiting.length],
          ['archive', '已归档', archived.length],
        ] as const).map(([id, label, count]) => (
          <button key={id} aria-pressed={view === id} onClick={() => { setView(id); setMatchCursor(0); }}
            data-zone={id === 'waiting' ? 'backlog' : id === 'today' ? 'active' : undefined} data-tool="state">
            {label}<b>{count}</b>
          </button>
        ))}
      </div>
      {searchHost && createPortal(
        <div className="gt-search" data-tour="goals-search" data-active={isSearching || undefined}>
          <Search size={14} className="gt-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="gt-search-input"
            aria-label="搜索目标"
            placeholder="搜索目标、备注或子步骤…"
            value={searchQuery}
            maxLength={200}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setMatchCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape' && searchQuery) {
                e.preventDefault();
                e.stopPropagation();
                clearSearch();
              } else if (e.key === 'Enter' && activeMatches.length > 0) {
                e.preventDefault();
                stepSearchMatch(e.shiftKey ? -1 : 1);
              }
            }} data-tool="search"
          />
          {isSearching && (
            <div className="gt-search-meta">
              <span className="gt-search-count" aria-live="polite">
                {activeMatches.length > 0
                  ? `${clampedMatchCursor + 1}/${activeMatches.length}`
                  : '0 项'}
              </span>
              {activeMatches.length > 1 && (
                <>
                  <button
                    type="button"
                    className="gt-search-nav"
                    aria-label="上一个匹配目标"
                    title="上一个匹配 (Shift+Enter)"
                    onClick={() => stepSearchMatch(-1)} data-tool="command"
                  >
                    <ChevronUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="gt-search-nav"
                    aria-label="下一个匹配目标"
                    title="下一个匹配 (Enter)"
                    onClick={() => stepSearchMatch(1)} data-tool="command"
                  >
                    <ChevronDown size={13} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="gt-search-clear"
                aria-label="清空目标搜索"
                title="清空搜索 (Esc)"
                onClick={() => {
                  clearSearch();
                  searchInputRef.current?.focus();
                }} data-tool="command"
              >
                <X size={13} />
              </button>
            </div>
          )}
        </div>,
        searchHost,
      )}
      {isSearching && otherViewMatches.length > 0 && activeMatches.length > 0 && (
        <div className="gt-search-cross" role="status">
          <span>其他视图匹配：</span>
          {otherViewMatches.map((item) => (
            <button
              key={item.view}
              type="button"
              className="gt-search-chip"
              onClick={() => {
                setView(item.view);
                setMatchCursor(0);
              }} data-tool="command"
            >
              {item.label} <b>{item.count}</b>
            </button>
          ))}
        </div>
      )}
      <GoalComposer
        laterView={view === 'later'}
        waitingView={view === 'waiting' || (locked && view === 'today')}
        onAddTask={onAddTask}
        goals={goals}
        onSaved={showSaved}
        onNotify={onNotify}
      />
      <div className="gt-bar">
        <div className="gt-bar-utils" role="group" aria-label="辅助工具">
          <button
            type="button"
            className="btn btn-sm gt-bar-icon gt-help-btn"
            title="目标使用说明"
            aria-label="目标使用说明"
            aria-expanded={guideOpen}
            aria-pressed={guideOpen}
            onClick={() => setGuideOpen((prev) => !prev)} data-tool="command"
          >
            <HelpCircle size={15} aria-hidden="true" />
          </button>
          {goalPeers && (
            <button
              type="button"
              className="btn btn-sm gt-bar-icon"
              aria-label="助手协作"
              title="助手协作"
              aria-expanded={collabOpen}
              aria-pressed={collabOpen}
              onClick={() => setCollabOpen((prev) => !prev)} data-tool="command"
            >
              <Bot size={15} aria-hidden="true" />
              {!!goalPeers.offlineGoalQueueCount && <small className="gt-badge">{goalPeers.offlineGoalQueueCount}</small>}
            </button>
          )}
          {trash}
        </div>
        <div className="gt-bar-primary" role="group" aria-label="列表操作">
          {(open || view === 'today' || view === 'later') && branches.size > 0 && (
            <button
              type="button"
              className="btn btn-sm gt-bar-pill"
              aria-label={anyBranchExpanded ? '全部收起' : '全部展开'}
              title={anyBranchExpanded ? '全部收起' : '全部展开'}
              onClick={() => foldAll(anyBranchExpanded)}
              data-tool="command"
            >
              {anyBranchExpanded ? (
                <ChevronsDownUp size={14} aria-hidden="true" />
              ) : (
                <ChevronsUpDown size={14} aria-hidden="true" />
              )}
              <span>{anyBranchExpanded ? '全部收起' : '全部展开'}</span>
            </button>
          )}
          {multiVisibleRoots.length > 0 && (
            <button
              type="button"
              className="btn btn-sm gt-bar-pill gt-batch-toggle"
              aria-label={multiSelectMode ? '退出多选' : '多选'}
              aria-pressed={multiSelectMode}
              title={multiSelectMode ? '退出多选' : '多选目标（复制或批量排期）'}
              onClick={() => toggleMultiSelectMode()}
              data-tool="command"
            >
              <ListChecks size={14} aria-hidden="true" />
              <span>{multiSelectMode ? '退出多选' : '多选'}</span>
            </button>
          )}
        </div>
        <span className="gt-root-zone" data-zone="active">今日目标顶层</span>
      </div>
      {collabOpen && goalPeers && (() => {
        const playbook = goalPeers.goalPlaybook ?? { style: 'balanced' as const, custom: '' };
        const preset = GOAL_PLAYBOOK_PRESETS[playbook.style] ?? GOAL_PLAYBOOK_PRESETS.balanced;
        const writers = goalPeers.active.filter(p => p.goals === true && p.goalScope === 'all');
        return (
          <section className="gt-guide" aria-label="助手目标协作规范">
            <div className="gt-guide-head">
              <strong>助手协作规范 · {preset.label}</strong>
              <button type="button" className="btn btn-sm" onClick={() => setCollabOpen(false)} data-tool="command">收起</button>
            </div>
            <p style={{ margin: '4px 0', fontSize: '12px', opacity: 0.85 }}>{preset.summary}</p>
            {playbook.custom && (
              <p style={{ margin: '4px 0', fontSize: '12px' }}>
                <strong>自定义习惯：</strong>{playbook.custom}
              </p>
            )}
            <p style={{ margin: '4px 0', fontSize: '12px', opacity: 0.75 }}>
              已授权助手：{writers.length ? writers.map(w => w.name).join('、') : '暂无（请在「偏好设置 → 外部助手」开启目标管理）'}
              {!!goalPeers.offlineGoalQueueCount && ` · 离线待同步 ${goalPeers.offlineGoalQueueCount} 条`}
            </p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  try {
                    setCollabCopy('busy');
                    await copyGoalText(buildGoalSyncPrompt(playbook));
                    setCollabCopy('copied');
                  } catch { setCollabCopy('failed'); }
                }} data-tool="command"
                disabled={collabCopy === 'busy'}
                aria-live="polite"
              >
                {collabCopy === 'copied' ? <CopySuccess /> : '复制完整协作提示词'}
              </button>
              {collabCopy === 'failed' && <span role="alert">复制失败，请检查剪贴板权限后重试。</span>}
              <span style={{ fontSize: '12px', opacity: 0.7, alignSelf: 'center' }}>
                可在「偏好设置 → 外部助手」修改协作风格与自定义习惯
              </span>
            </div>
          </section>
        );
      })()}
      {guideOpen && (
        <section className="gt-guide" aria-label="目标使用说明">
          <div className="gt-guide-head">
            <strong>目标使用说明</strong>
            <button
              type="button"
              className="gt-icon"
              aria-label="关闭目标使用说明"
              onClick={() => setGuideOpen(false)} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>
          <ul className="gt-guide-list">
            <li><b>录入与拆解：</b>在输入框按回车添加单条目标，或直接粘贴多行缩进清单一次导入；点剪刀图标可拆出子步骤，并切换按顺序（排列）或自由组合。</li>
            <li><b>视图、搜索与改期：</b>「今日」含当天及自动顺延的未完成项，「以后」存放未来日程，「待安排」暂存灵感；顶部搜索框支持按标题、备注与子步骤即时筛选高亮并跨视图跳转，任意页面按 Ctrl+K 也能直接搜目标定位。</li>
            <li><b>定时、预期与资料：</b>打开目标操作可设置时段/重复/提醒、查看助手设置的预期应用与网站（专注时提示跑偏），并可关联本地文件、文件夹或网页链接。</li>
            <li><b>本轮专注与恢复：</b>点击目标前的圆点即可带入本轮专注；点「已完成」查看收起的步骤，普通目标整组完成后自动归档，误删可从回收站恢复，历史版本支持随时回退。</li>
            <li><b>外部助手协作：</b>在「偏好设置 → 外部助手」确认配对前核对目标和资料权限。已连接的助手可在卡片上复制升级指令。</li>
          </ul>
        </section>
      )}
      {view === 'today' && focusSlot && (
        <div
          className={'gt-now-banner is-' + focusSlot.kind + (slotOffscreen ? ' is-offscreen' : '')}
          role="region"
          aria-label="当前时段目标"
        >
          <button
            type="button"
            className="gt-now-banner-main"
            title="定位到该时段目标"
            onClick={() => locateFocusSlot(true)} data-tool="command"
          >
            <span className="gt-now-badge">
              {focusSlot.kind === 'active' && <i className="gt-live-dot" aria-hidden="true" />}
              {focusSlot.kind === 'active' ? '当前时段' : focusSlot.kind === 'next' ? '下一时段' : '最近时段'}
            </span>
            <time className="gt-now-range">{focusSlot.window.rangeLabel}</time>
            <strong className="gt-now-title">{focusSlot.task.name}</strong>
            <small className="gt-now-delta">{formatSlotDelta(focusSlot)}</small>
          </button>
          <button
            type="button"
            className="gt-now-locate"
            aria-label="定位当前时段目标"
            title="定位当前时段目标"
            onClick={() => locateFocusSlot(true)} data-tool="command"
          >
            <Crosshair size={13} />
            <span>{slotOffscreen ? '回到当前' : '定位'}</span>
          </button>
        </div>
      )}
      <div ref={list} className="gt-scroll" onScroll={checkSlotVisibility}>
        {goals.error && <small role="alert">{goals.error}</small>}
        {view === 'round' && <section className="gt-round-list">
          {isSearching && !filteredRoundMembers.length && (
            <div className="gt-empty gt-search-empty" role="status">
              <Search size={24} />
              <strong>未在「{GOAL_VIEW_LABELS[view]}」找到「{searchQuery.trim()}」</strong>
              {otherViewMatches.length > 0 ? (
                <>
                  <span>其他视图共有 {otherViewMatches.reduce((sum, item) => sum + item.count, 0)} 项匹配，可直接切换查看：</span>
                  <div className="gt-search-empty-actions">
                    {otherViewMatches.map((item) => (
                      <button
                        key={item.view}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => { setView(item.view); setMatchCursor(0); }} data-tool="command"
                      >
                        {item.label} · {item.count}
                      </button>
                    ))}
                    <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                  </div>
                </>
              ) : (
                <>
                  <span>试试更短的关键词，或清空搜索查看全部目标。</span>
                  <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                </>
              )}
            </div>
          )}
          {!isSearching && !roundMembers.length && !available.length && <div className="gt-empty">
            <Target size={26}/><strong>选一件事开始专注</strong>
            <span>先在下方添加今天要做的事。</span>
          </div>}
          {filteredRoundMembers.map((task, i) => <article key={task.id} data-node={task.id} className={highlightedId === task.id ? 'gt-highlighted' : undefined}>
            <b>{String(i + 1).padStart(2, '0')}</b>
            <button title="在目标清单中定位" onClick={() => {
              setSearchQuery('');
              setView(later.has(task.id) ? 'later' : 'today');
              setFoldOverrides(prev => revealGoal(tasks, task.id, prev));
              jump.current = { id: task.id, focus: true };
            }} data-tool="command">{isSearching ? renderHighlighted(task.name, searchResult.words) : task.name}</button>
            {!task.done && <button disabled={busyRound} onClick={() => locked
              ? void changeRoundTask(task, 'complete') : onToggle(task.id)} data-tool="command">完成</button>}
            <button disabled={busyRound} onClick={() => void changeRoundTask(task, 'remove')} data-tool="command">移出本轮</button>
          </article>)}
          {!isSearching && !!available.length && <RoundPicker tasks={available} disabled={busyRound || roundMembers.length >= 32}
            add={task => void changeRoundTask(task, 'add')} />}
        </section>}
        {open && (
          <div className="gt-pool">
            {isSearching && !poolRoots.length && (
              <div className="gt-empty gt-search-empty" role="status">
                <Search size={24} />
                <strong>未在「{GOAL_VIEW_LABELS[view]}」找到「{searchQuery.trim()}」</strong>
                {otherViewMatches.length > 0 ? (
                  <>
                    <span>其他视图共有 {otherViewMatches.reduce((sum, item) => sum + item.count, 0)} 项匹配，可直接切换查看：</span>
                    <div className="gt-search-empty-actions">
                      {otherViewMatches.map((item) => (
                        <button
                          key={item.view}
                          type="button"
                          className="btn btn-sm"
                          onClick={() => { setView(item.view); setMatchCursor(0); }} data-tool="command"
                        >
                          {item.label} · {item.count}
                        </button>
                      ))}
                      <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                    </div>
                  </>
                ) : (
                  <>
                    <span>试试更短的关键词，或清空搜索查看全部目标。</span>
                    <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                  </>
                )}
              </div>
            )}
            {!isSearching && !waiting.length && (
              <div className="gt-empty">
                <Inbox size={26} />
                <strong>待安排区为空</strong>
                <span>在下方新建、粘贴列表，或把目标拖到这里暂存。</span>
              </div>
            )}
            {!!waiting.length && (!isSearching || poolRoots.length > 0) && (
              <div className="gt-tools">
                <strong>待安排 · {waiting.length}</strong>
                {!multiSelectMode && (
                  <>
                    <button
                      style={{ marginLeft: 'auto' }}
                      onClick={() => setChecked(batch.length === waiting.length ? [] : waiting.map((t) => t.id))} data-tool="command"
                    >
                      全选 / 取消
                    </button>
                    {batch.length > 0 && (
                      <>
                        <button onClick={() => arrange(batch.map((t) => t.id))} data-tool="command">
                          批量设置时间 ({batch.length})
                        </button>
                        <button onClick={() => void muteReminders(batch.map((t) => t.id))} data-tool="command">
                          关闭提醒
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
            {open && multiBar}
            {poolRoots
              .map((t) =>
                row(
                  t,
                  s.goals.find((g) => g.versions.at(-1)?.items.some((node) => node.id === t.id))?.id ?? t.id,
                  true,
                ),
              )}
          </div>
        )}
        {view === 'archive' && <section className="gt-archive" aria-label="已归档目标">
          <button className="btn btn-sm" onClick={() => setView('today')} data-tool="command">← 返回今日目标</button>
          {isSearching && !filteredArchived.length && (
            <div className="gt-empty gt-search-empty" role="status">
              <Search size={24} />
              <strong>未在「{GOAL_VIEW_LABELS[view]}」找到「{searchQuery.trim()}」</strong>
              {otherViewMatches.length > 0 ? (
                <>
                  <span>其他视图共有 {otherViewMatches.reduce((sum, item) => sum + item.count, 0)} 项匹配，可直接切换查看：</span>
                  <div className="gt-search-empty-actions">
                    {otherViewMatches.map((item) => (
                      <button
                        key={item.view}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => { setView(item.view); setMatchCursor(0); }} data-tool="command"
                      >
                        {item.label} · {item.count}
                      </button>
                    ))}
                    <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                  </div>
                </>
              ) : (
                <>
                  <span>试试更短的关键词，或清空搜索查看全部目标。</span>
                  <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                </>
              )}
            </div>
          )}
          {!isSearching && !archived.length && (
            <div className="gt-empty">
              <Archive size={26} />
              <strong>还没有已归档目标</strong>
              <span>普通目标和全部步骤完成后会自动移到这里，重复日程保留在今日目标。</span>
            </div>
          )}
          {filteredArchived.map(goal => {
            const { items } = latest(goal);
            const root = items[0];
            return <article key={goal.id} data-node={goal.id} className={highlightedId === goal.id ? 'gt-highlighted' : undefined}>
              <details open={isSearching || highlightedId === goal.id || undefined}>
                <summary data-tool="command">
                  {root.abandoned && '已放弃 · '}
                  {isSearching ? renderHighlighted(root.name, searchResult.words) : root.name}
                </summary>
                {root.abandoned && (
                  <p>{localDay(root.abandoned.at)} · {isSearching ? renderHighlighted(root.abandoned.reason, searchResult.words) : root.abandoned.reason}</p>
                )}
                {root.note && <p>{isSearching ? renderHighlighted(root.note, searchResult.words) : root.note}</p>}
                {items.slice(1).map(step => (
                  <p key={step.id}>
                    {step.done ? '✓' : '○'}{' '}
                    {isSearching ? renderHighlighted(step.name, searchResult.words) : step.name}
                    {step.note && <> · {isSearching ? renderHighlighted(step.note, searchResult.words) : step.note}</>}
                  </p>
                ))}
              </details>
              <button className="btn btn-sm" onClick={() => onHistory(goal.id)} data-tool="command">历史</button>
              <button className="btn btn-sm" onClick={() => void dispatch({ type: 'reopen', id: goal.id })} data-tool="command">
                {root.abandoned ? '恢复目标' : items.length > 1 && !root.undo ? '重新打开全部步骤' : '撤销完成'}
              </button>
              <button className="gt-icon" aria-label={'删除归档目标 ' + root.name} onClick={() => onRemove(goal.id)} data-tool="command"><Trash2 size={14}/></button>
            </article>;
          })}
        </section>}
        {(view === 'today' || view === 'later' || open) && <div className="gt-live" data-drop-only={open || undefined}>
          {(view === 'today' || view === 'later') && multiBar}
          {open && <strong>拖到目标清单</strong>}
          {!open && !firstRoot && isSearching && (
            <div className="gt-empty gt-search-empty" role="status">
              <Search size={24} />
              <strong>未在「{GOAL_VIEW_LABELS[view]}」找到「{searchQuery.trim()}」</strong>
              {otherViewMatches.length > 0 ? (
                <>
                  <span>其他视图共有 {otherViewMatches.reduce((sum, item) => sum + item.count, 0)} 项匹配，可直接切换查看：</span>
                  <div className="gt-search-empty-actions">
                    {otherViewMatches.map((item) => (
                      <button
                        key={item.view}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => { setView(item.view); setMatchCursor(0); }} data-tool="command"
                      >
                        {item.label} · {item.count}
                      </button>
                    ))}
                    <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                  </div>
                </>
              ) : (
                <>
                  <span>试试更短的关键词，或清空搜索查看全部目标。</span>
                  <button type="button" className="btn btn-sm" onClick={clearSearch} data-tool="command">清空搜索</button>
                </>
              )}
            </div>
          )}
          {!open && !firstRoot && !isSearching && <div className="gt-empty">
            <ListTree size={28}/>
            <strong>{view === 'later' ? '还没有未来的安排' : '今天想推进什么？'}</strong>
            <span>{view === 'later' ? '下方选明天或其他日期，到当天自动移入今日。' : '在下方输入目标，或粘贴多行清单。'}</span>
          </div>}
          {view === 'today' && !isSearching && !!overdue.size && (
            <section className="gt-rollover" aria-label={carriedTitle}>
              <div className="gt-rollover-head">
                <span className="gt-rollover-icon" aria-hidden="true"><CalendarDays size={16} /></span>
                <div className="gt-rollover-copy">
                  <strong>{carriedTitle} · {overdue.size} 项已带入今日</strong>
                  <small>自动顺延，可直接开始专注；点日期可快速改期</small>
                </div>
                <div className="gt-rollover-actions">
                  <button type="button" aria-pressed={batchMode} onClick={() => {
                    const next = !batchMode;
                    setBatchMode(next);
                    setReview(next ? [...overdue] : []);
                  }} data-tool="command">{batchMode ? '完成整理' : '整理'}</button>
                  <button type="button" className="is-primary" disabled={busyDay}
                    onClick={() => void processDay(pendingIds, today)} data-tool="command">全部顺延</button>
                </div>
              </div>
              {batchMode && <BatchTriage today={today} count={selectedOverdue.length}
                allSelected={selectedOverdue.length === overdue.size} busy={busyDay}
                onToggleAll={() => setReview(selectedOverdue.length === overdue.size ? [] : [...overdue])}
                apply={(day, reason) => void processDay(selectedOverdue, day, reason)} />}
            </section>
          )}
          {view === 'later' &&
            future.map((t, index) => {
              const day = days.get(t.id);
              const prevDay = days.get(future[index - 1]?.id);
              const nextDay = days.get(future[index + 1]?.id);
              const heading = day && day !== prevDay;
              const win = taskTimeWindow(t, now) ?? undefined;
              const prevTimed = !heading && future[index - 1] && !!taskTimeWindow(future[index - 1], now);
              const nextTimed = nextDay === day && future[index + 1] && !!taskTimeWindow(future[index + 1], now);
              return (
                <Fragment key={t.id}>
                  {heading && <h3 className="gt-day-heading">{day === tomorrow ? '明天 · ' : ''}{day}</h3>}
                  {row(
                    t,
                    t.id,
                    false,
                    0,
                    false,
                    win,
                    win ? { isAnchor: false, tlFirst: !prevTimed, tlLast: !nextTimed } : undefined,
                  )}
                </Fragment>
              );
            })}
          {view === 'today' && (
            <>
              {timelineData.overdue.map((t) => row(t, t.id, false))}
              {timelineData.timed.length > 0 && (
                <>
                  <h3 className="gt-day-heading gt-section-heading">
                    <span>按时间安排 · {timelineData.timed.length}</span>
                    <small>{formatClock(now)}</small>
                  </h3>
                  {timelineData.timed.map((entry, idx) => {
                    const isFirst = idx === 0 && timelineData.nowDividerIndex !== 0;
                    const isLast =
                      idx === timelineData.timed.length - 1 &&
                      timelineData.nowDividerIndex !== timelineData.timed.length;
                    return (
                      <Fragment key={entry.task.id}>
                        {timelineData.nowDividerIndex === idx && (
                          <div
                            className="gt-now-line"
                            data-tl-first={idx === 0 ? 'true' : undefined}
                            role="separator"
                            aria-label={'当前时间 ' + formatClock(now)}
                          >
                            <div className="gt-now-gutter">
                              <time>{formatClock(now)}</time>
                              <span className="gt-tl-axis" aria-hidden="true">
                                <i className="gt-now-dot" />
                              </span>
                            </div>
                            <div className="gt-now-track">
                              <span>现在</span>
                            </div>
                          </div>
                        )}
                        {row(entry.task, entry.task.id, false, 0, false, entry.window, {
                          isAnchor: focusSlot?.task.id === entry.task.id,
                          kind: focusSlot?.task.id === entry.task.id ? focusSlot.kind : undefined,
                          progress: focusSlot?.task.id === entry.task.id ? focusSlot.progress : undefined,
                          tlFirst: isFirst,
                          tlLast: isLast,
                        })}
                      </Fragment>
                    );
                  })}
                  {timelineData.nowDividerIndex === timelineData.timed.length && (
                    <div
                      className="gt-now-line"
                      data-tl-last="true"
                      role="separator"
                      aria-label={'当前时间 ' + formatClock(now)}
                    >
                      <div className="gt-now-gutter">
                        <time>{formatClock(now)}</time>
                        <span className="gt-tl-axis" aria-hidden="true">
                          <i className="gt-now-dot" />
                        </span>
                      </div>
                      <div className="gt-now-track">
                        <span>现在</span>
                      </div>
                    </div>
                  )}
                </>
              )}
              {timelineData.untimed.length > 0 && (
                <>
                  {timelineData.timed.length > 0 ? (
                    <h3 className="gt-day-heading gt-section-heading">
                      <span>未安排时间 · {timelineData.untimed.length}</span>
                    </h3>
                  ) : (
                    overdue.size > 0 && (
                      <h3 className="gt-day-heading">今天的安排 · {timelineData.untimed.length}</h3>
                    )
                  )}
                  {timelineData.untimed.map((t) => row(t, t.id, false))}
                </>
              )}
            </>
          )}
          {completedGroup(filteredCompletedRoots.map(t => row(t, t.id, false, 0, false, taskTimeWindow(t, now) ?? undefined)), isSearching)}
        </div>}
      </div>
    </div>
  );
}


function dayPresets(today: string) {
  const base = +new Date(today + 'T12:00');
  const monday = 8 - (new Date(base).getDay() || 7);
  return { tomorrow: localDay(base, 1), after: localDay(base, 2), monday: localDay(base, monday) };
}

function DayMenu({ today, current, busy, apply }: {
  today: string;
  current?: string;
  busy: boolean;
  apply: (day: string, reason?: string) => void;
}) {
  const [mode, setMode] = useState('');
  const [reason, setReason] = useState('');
  const { tomorrow, after, monday } = dayPresets(today);
  const run = (day: string, why?: string) => { if (!busy) apply(day, why); };
  return <div className="gt-dayplan">
    <div className="gt-day-grid" role="group" aria-label="快捷改期">
      <button type="button" className={current === today ? 'is-current' : ''}
        disabled={busy || current === today} onClick={() => run(today)} data-tool="command">
        {current && current < today ? '今天继续' : '今天'}
      </button>
      <button type="button" disabled={busy} onClick={() => run(tomorrow)} data-tool="command">明天</button>
      <button type="button" disabled={busy} onClick={() => run(after)} data-tool="command">后天</button>
      <button type="button" disabled={busy} onClick={() => run(monday)} data-tool="command">下周一</button>
    </div>
    <label className="gt-day-custom" data-disabled={busy || undefined}>
      <CalendarDays size={14} /><span>自定义日期</span>
      <input type="date" aria-label="自定义日期" min={today} disabled={busy}
        onChange={e => { if (e.target.value && e.target.validity.valid) run(e.target.value); }} data-tool="settings" />
    </label>
    <hr />
    <div className="gt-day-row">
      <button type="button" disabled={busy} onClick={() => run('waiting')} data-tool="command"><Inbox size={14} />暂存到待安排</button>
      <button type="button" disabled={busy} onClick={() => run('complete')} data-tool="command"><Check size={14} />标记完成</button>
      <button type="button" className="gt-danger" aria-expanded={mode === 'abandon'} disabled={busy}
        onClick={() => setMode(mode === 'abandon' ? '' : 'abandon')} data-tool="command"><X size={14} />放弃</button>
    </div>
    {mode === 'abandon' && <div className="gt-abandon">
      <input aria-label="放弃原因" placeholder="填写放弃原因" maxLength={500} value={reason} disabled={busy}
        onChange={e => setReason(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (reason.trim()) run('abandon', reason);
          }
        }} data-tool="settings" />
      <button type="button" disabled={busy || !reason.trim()} onClick={() => run('abandon', reason)} data-tool="command">确认放弃</button>
    </div>}
  </div>;
}

function BatchTriage({ today, count, allSelected, busy, onToggleAll, apply }: {
  today: string;
  count: number;
  allSelected: boolean;
  busy: boolean;
  onToggleAll: () => void;
  apply: (day: string, reason?: string) => void;
}) {
  const [abandon, setAbandon] = useState(false);
  const [reason, setReason] = useState('');
  const { tomorrow, after, monday } = dayPresets(today);
  const run = (day: string, why?: string) => { if (!busy && count) apply(day, why); };
  const empty = !count || busy;
  return <div className="gt-triage">
    <div className="gt-triage-top">
      <strong>{count ? `已选 ${count} 项` : '选择要整理的目标'}</strong>
      <button type="button" onClick={onToggleAll} data-tool="command">{allSelected ? '取消全选' : '全选'}</button>
    </div>
    <div className="gt-day-grid" role="group" aria-label="批量改期">
      <button type="button" disabled={empty} onClick={() => run(today)} data-tool="command">今天继续</button>
      <button type="button" disabled={empty} onClick={() => run(tomorrow)} data-tool="command">明天</button>
      <button type="button" disabled={empty} onClick={() => run(after)} data-tool="command">后天</button>
      <button type="button" disabled={empty} onClick={() => run(monday)} data-tool="command">下周一</button>
    </div>
    <div className="gt-day-row">
      <label className="gt-day-custom" data-disabled={empty || undefined}>
        <CalendarDays size={13} /><span>选日期</span>
        <input type="date" aria-label="批量自定义日期" min={tomorrow} disabled={empty}
          onChange={e => { if (e.target.value && e.target.validity.valid) run(e.target.value); }} data-tool="settings" />
      </label>
      <button type="button" disabled={empty} onClick={() => run('complete')} data-tool="command"><Check size={14} />完成</button>
      <button type="button" disabled={empty} onClick={() => run('waiting')} data-tool="command"><Inbox size={14} />暂存</button>
      <button type="button" className="gt-danger" aria-expanded={abandon} disabled={empty}
        onClick={() => setAbandon(v => !v)} data-tool="command"><X size={14} />放弃</button>
    </div>
    {abandon && <div className="gt-abandon">
      <input aria-label="放弃原因" placeholder="填写放弃原因" maxLength={500} value={reason} disabled={empty}
        onChange={e => setReason(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (reason.trim()) run('abandon', reason);
          }
        }} data-tool="settings" />
      <button type="button" disabled={empty || !reason.trim()} onClick={() => run('abandon', reason)} data-tool="command">确认放弃</button>
    </div>}
  </div>;
}

function RoundPicker({ tasks, disabled, add }: {
  tasks: Task[];
  disabled: boolean;
  add: (task: Task) => void;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = tasks.filter(task => task.name.toLowerCase().includes(needle));
  return <div className="gt-round-picker">
    <input type="search" aria-label="搜索待办" placeholder="搜索待办，加入本轮" value={query}
      onChange={event => setQuery(event.target.value)} maxLength={500} data-tool="search"/>
    {matches.slice(0, 12).map(task => <button key={task.id} disabled={disabled} onClick={() => add(task)} data-tool="command">
      <span>{task.name}</span><strong><Plus size={14}/>加入本轮</strong>
    </button>)}
    {!matches.length && <small>没有匹配的待办</small>}
    {matches.length > 12 && <small>还有 {matches.length - 12} 项，输入关键词缩小范围。</small>}
  </div>;
}
