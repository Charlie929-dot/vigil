import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, FolderTree, Plus } from 'lucide-react';
import type { FocusTask as Task } from '../../types';
import type { NodeProgressStats, TaskTreeStats } from '../../engine/taskTree';

const MAX_DIRECT_CELLS = 12;
const LONG_PRESS_MS = 320;

interface GroupedBlock {
  kind: 'filled' | 'group' | 'hollow' | 'hollow-group';
  count: number;
  label: string;
}

function buildTrackBlocks(ownUnits: number, targetUnits?: number): GroupedBlock[] {
  const blocks: GroupedBlock[] = [];
  if (ownUnits === 0 && targetUnits === undefined) return blocks;

  if (targetUnits !== undefined && targetUnits <= MAX_DIRECT_CELLS) {
    for (let i = 0; i < Math.min(ownUnits, targetUnits); i++) {
      blocks.push({ kind: 'filled', count: 1, label: `第 ${i + 1} 单元` });
    }
    for (let i = ownUnits; i < targetUnits; i++) {
      blocks.push({ kind: 'hollow', count: 1, label: `待推进第 ${i + 1} 单元` });
    }
    return blocks;
  }

  // Large counts or unlimited with > 12: group by 10s, 5s, and remainder 1s
  if (ownUnits > MAX_DIRECT_CELLS) {
    const tens = Math.floor(ownUnits / 10);
    const remAfterTens = ownUnits % 10;
    const fives = Math.floor(remAfterTens / 5);
    const ones = remAfterTens % 5;
    for (let i = 0; i < Math.min(tens, 6); i++) {
      blocks.push({ kind: 'group', count: 10, label: '已推进 10 单元组' });
    }
    if (tens > 6) {
      blocks.push({ kind: 'group', count: (tens - 6) * 10, label: `已推进 ${(tens - 6) * 10} 单元组` });
    }
    for (let i = 0; i < fives; i++) {
      blocks.push({ kind: 'group', count: 5, label: '已推进 5 单元组' });
    }
    for (let i = 0; i < ones; i++) {
      blocks.push({ kind: 'filled', count: 1, label: '已推进 1 单元' });
    }
  } else {
    for (let i = 0; i < ownUnits; i++) {
      blocks.push({ kind: 'filled', count: 1, label: `第 ${i + 1} 单元` });
    }
  }

  if (targetUnits !== undefined && targetUnits > ownUnits) {
    const remaining = targetUnits - ownUnits;
    if (remaining <= 4) {
      for (let i = 0; i < remaining; i++) {
        blocks.push({ kind: 'hollow', count: 1, label: '剩余 1 单元' });
      }
    } else {
      blocks.push({ kind: 'hollow-group', count: remaining, label: `剩余 ${remaining} 单元` });
    }
  }
  return blocks;
}

export function TaskUnitTrack({
  task,
  stats,
  hasChildren,
  folded,
  onQuickAdd,
  onOpenRecord,
  onOpenInspect,
}: {
  task: Task;
  stats: NodeProgressStats;
  hasChildren: boolean;
  folded: boolean;
  onQuickAdd: () => Promise<boolean> | boolean | void;
  onOpenRecord: (anchor: HTMLElement) => void;
  onOpenInspect: (anchor: HTMLElement) => void;
}) {
  const own = stats.ownUnits;
  const tree = stats.treeUnits;
  const target = task.targetUnits;
  const isQuantitative = target !== undefined;
  const ownQuotaFull = isQuantitative && own >= target;
  const canAddProgress = !task.done && !ownQuotaFull;
  const blocks = buildTrackBlocks(own, target);

  const [justAdded, setJustAdded] = useState(false);
  const [holding, setHolding] = useState(false);
  const pressTimerRef = useRef<number | undefined>(undefined);
  const longPressedRef = useRef(false);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const addBusyRef = useRef(false);

  useEffect(() => () => {
    window.clearTimeout(pressTimerRef.current);
    window.clearTimeout(flashTimerRef.current);
  }, []);

  function clearHold() {
    window.clearTimeout(pressTimerRef.current);
    pressTimerRef.current = undefined;
    setHolding(false);
  }

  const ownLabel = isQuantitative ? `${own}/${target}` : `${own}`;
  const summaryLabel = hasChildren
    ? `自身 ${ownLabel} · 含子项 ${tree}`
    : isQuantitative
      ? `${own}/${target} 单元`
      : own === 0
        ? '0 单元'
        : `${own} 单元`;

  return (
    <div
      className={
        'tt-track-wrap' +
        (task.done ? ' is-done' : '') +
        (folded && hasChildren ? ' is-folded' : '')
      }
      data-tt-mode={isQuantitative ? 'quantitative' : 'unlimited'}
      data-tt-done={task.done || undefined}
    >
      <button
        type="button"
        className="tt-track-btn"
        aria-label={`查看「${task.name}」推进记录与上限（${summaryLabel}）`}
        title={`点击查看推进记录、调整上限与撤销 · ${summaryLabel}${stats.todayOwnUnits > 0 ? ` · 今日自身 +${stats.todayOwnUnits}` : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenInspect(e.currentTarget);
        }}
        data-tool="state"
      >
        <span className="tt-track-visual" aria-hidden="true">
          {task.done && <span className="tt-cap-line" />}
          {blocks.length === 0 ? (
            <span className="tt-foundation" />
          ) : (
            <span className="tt-cells">
              {blocks.map((block, idx) => (
                <span
                  key={idx}
                  className={
                    block.kind === 'filled'
                      ? 'tt-cell is-filled'
                      : block.kind === 'group'
                        ? 'tt-cell is-group'
                        : block.kind === 'hollow'
                          ? 'tt-cell is-hollow'
                          : 'tt-cell is-hollow-group'
                  }
                >
                  {block.kind === 'group' ? `×${block.count}` : block.kind === 'hollow-group' ? `+${block.count}` : null}
                </span>
              ))}
            </span>
          )}
          {!isQuantitative && !task.done && <span className="tt-open-tail">⋯</span>}
          {task.done && (
            <span className="tt-done-mark">
              <Check size={10} strokeWidth={3} />
            </span>
          )}
        </span>
        <span className="tt-track-label">
          {hasChildren ? (
            <>
              <span className="tt-own-val">自身 {ownLabel}</span>
              <span className="tt-sep">·</span>
              <span className="tt-tree-val">含子项 {tree}</span>
            </>
          ) : (
            <span className="tt-own-val">{ownLabel}{!isQuantitative ? 'u' : 'u'}</span>
          )}
        </span>
      </button>
      <button
        type="button"
        className={'tt-add-btn' + (justAdded ? ' is-popped' : '') + (holding ? ' is-holding' : '')}
        disabled={!canAddProgress}
        aria-label={`「${task.name}」推进 +1（长按或右键选择其他数量与备注）`}
        title={
          task.done
            ? '已完成，如需继续请先重新打开'
            : ownQuotaFull
              ? '自身已满额，等待子项完成或提高上限'
              : '点击 +1 · 长按或右键选择其他推进数量与备注'
        }
        onPointerDown={(e) => {
          if (!canAddProgress || e.button !== 0) return;
          e.stopPropagation();
          longPressedRef.current = false;
          setHolding(true);
          const anchor = e.currentTarget;
          pressTimerRef.current = window.setTimeout(() => {
            longPressedRef.current = true;
            setHolding(false);
            if (anchor.isConnected) onOpenRecord(anchor);
          }, LONG_PRESS_MS);
        }}
        onPointerUp={clearHold}
        onPointerLeave={clearHold}
        onPointerCancel={clearHold}
        onContextMenu={(e) => {
          if (!canAddProgress) return;
          e.preventDefault();
          e.stopPropagation();
          clearHold();
          onOpenRecord(e.currentTarget);
        }}
        onClick={async (e) => {
          e.stopPropagation();
          clearHold();
          if (longPressedRef.current) {
            longPressedRef.current = false;
            return;
          }
          if (!canAddProgress || addBusyRef.current) return;
          addBusyRef.current = true;
          try {
            const res = await onQuickAdd();
            if (res !== false) {
              setJustAdded(true);
              window.clearTimeout(flashTimerRef.current);
              flashTimerRef.current = window.setTimeout(() => setJustAdded(false), 520);
            }
          } finally {
            addBusyRef.current = false;
          }
        }}
        data-tool="command"
      >
        <Plus size={12} strokeWidth={2.5} />
      </button>
    </div>
  );
}

interface OverviewTreeNode {
  task: Task;
  children: OverviewTreeNode[];
}

function buildOverviewForest(items: Task[]): OverviewTreeNode[] {
  const map = new Map<string, OverviewTreeNode>();
  const roots: OverviewTreeNode[] = [];
  for (const t of items) {
    map.set(t.id, { task: t, children: [] });
  }
  for (const t of items) {
    const node = map.get(t.id)!;
    if (t.parentId && map.has(t.parentId)) {
      map.get(t.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function OverviewNodeView({
  node,
  stats,
  maxOwn,
  depth,
  onLocate,
}: {
  node: OverviewTreeNode;
  stats: TaskTreeStats;
  maxOwn: number;
  depth: number;
  onLocate: (nodeId: string) => void;
}) {
  const t = node.task;
  const nodeStats = stats.byNode.get(t.id);
  const own = nodeStats?.ownUnits ?? 0;
  const tree = nodeStats?.treeUnits ?? own;
  const childSum = Math.max(0, tree - own);
  const hasChildren = node.children.length > 0;
  const pct = t.targetUnits !== undefined
    ? Math.min(100, Math.round((own / Math.max(1, t.targetUnits)) * 100))
    : own > 0
      ? Math.max(18, Math.round((own / maxOwn) * 100))
      : 0;

  if (hasChildren) {
    return (
      <div
        className={
          'tt-ov-group' +
          (depth === 0 ? ' is-root' : '') +
          (t.done ? ' is-done' : '')
        }
        data-depth={Math.min(depth, 4)}
      >
        <button
          type="button"
          className="tt-ov-group-head"
          title={`${t.name} · 自身 ${own}${t.targetUnits !== undefined ? `/${t.targetUnits}` : ''} · 子项汇总 ${childSum} · 含子项共 ${tree} 单元 · 点击定位`}
          aria-label={`定位到父任务「${t.name}」，自身 ${own} 单元，含子项共 ${tree} 单元`}
          onClick={() => onLocate(t.id)}
          data-tool="command"
        >
          <span className="tt-ov-group-name">
            <FolderTree size={12} aria-hidden="true" />
            <span>{t.name}</span>
            {t.done && <span className="tt-ov-done-tag">✓</span>}
          </span>
          <span className="tt-ov-group-stats">
            <span className="tt-ov-mini-bar" aria-hidden="true">
              <span className="tt-ov-mini-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="tt-ov-stat-own">
              自身 {own}{t.targetUnits !== undefined ? `/${t.targetUnits}` : ''}u
            </span>
            <span className="tt-ov-stat-sep">·</span>
            <span className="tt-ov-stat-total">含子项 {tree}u</span>
          </span>
        </button>
        <div className="tt-ov-group-body" role="list" aria-label={`${t.name} 的子任务`}>
          {node.children.map((child) => (
            <OverviewNodeView
              key={child.task.id}
              node={child}
              stats={stats}
              maxOwn={maxOwn}
              depth={depth + 1}
              onLocate={onLocate}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      role="listitem"
      className={
        'tt-ov-leaf' +
        (depth === 0 ? ' is-root' : '') +
        (t.done ? ' is-done' : '') +
        (own === 0 ? ' is-empty' : '')
      }
      title={`${t.name} · 自身 ${own}${t.targetUnits !== undefined ? `/${t.targetUnits}` : ''} 单元${t.done ? '（已完成）' : ''} · 点击定位`}
      aria-label={`定位到「${t.name}」，自身 ${own} 单元${t.done ? '，已完成' : ''}`}
      onClick={() => onLocate(t.id)}
      data-tool="command"
    >
      <span className="tt-ov-leaf-top">
        <span className="tt-ov-leaf-name">{t.name}</span>
        <span className="tt-ov-leaf-count">
          {own}
          {t.targetUnits !== undefined ? `/${t.targetUnits}` : ''}u
          {t.done ? ' ✓' : ''}
        </span>
      </span>
      <span className="tt-ov-leaf-bar" aria-hidden="true">
        <span className="tt-ov-leaf-fill" style={{ width: `${pct}%` }} />
      </span>
    </button>
  );
}

export function TaskTreeBuilding({
  items,
  stats,
  onLocate,
}: {
  items: Task[];
  stats: TaskTreeStats;
  onLocate: (nodeId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  const maxOwn = Math.max(1, ...items.map((t) => stats.byNode.get(t.id)?.ownUnits ?? 0));
  const forest = buildOverviewForest(items);

  // Build simple overall progress line segments (one segment per node in DFS order,
  // or a single proportional track if caps are set).
  const cappedNodes = items.filter((t) => t.targetUnits !== undefined);
  const totalTarget = cappedNodes.reduce((sum, t) => sum + (t.targetUnits ?? 0), 0);
  const totalCappedOwn = cappedNodes.reduce(
    (sum, t) => sum + Math.min(stats.byNode.get(t.id)?.ownUnits ?? 0, t.targetUnits ?? 0),
    0,
  );
  const doneCount = items.filter((t) => t.done).length;
  const overallPct =
    totalTarget > 0
      ? Math.min(100, Math.round((totalCappedOwn / totalTarget) * 100))
      : stats.totalUnits > 0
        ? Math.min(100, Math.max(16, Math.round((doneCount / items.length) * 100) || 35))
        : 0;

  return (
    <div
      className={'tt-building' + (expanded ? ' is-expanded' : ' is-collapsed')}
      role="region"
      aria-label="任务树推进概览"
    >
      <button
        type="button"
        className="tt-building-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        data-tool="command"
      >
        <span className="tt-building-title">
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <span>推进概览</span>
        </span>
        {!expanded && (
          <span
            className={'tt-ov-summary-line' + (stats.totalUnits === 0 ? ' is-empty' : '')}
            aria-hidden="true"
          >
            <span className="tt-ov-summary-fill" style={{ width: `${overallPct}%` }} />
          </span>
        )}
        <span className="tt-building-meta">
          整树 <strong>{stats.totalUnits}</strong>u
          {totalTarget > 0 && <> / {totalTarget}u</>}
          {stats.todayUnits > 0 && <> · 今日 <strong>+{stats.todayUnits}</strong></>}
          {stats.todayCompletions > 0 && <> · 封顶 <strong>{stats.todayCompletions}</strong></>}
        </span>
      </button>
      {expanded && (
        <div className="tt-ov-tree">
          {forest.map((rootNode) => (
            <OverviewNodeView
              key={rootNode.task.id}
              node={rootNode}
              stats={stats}
              maxOwn={maxOwn}
              depth={0}
              onLocate={onLocate}
            />
          ))}
        </div>
      )}
    </div>
  );
}
