import { useMemo, useState } from 'react';
import { Check, ChevronRight, Clock3, Copy, Minus, Monitor, Paperclip, StickyNote } from 'lucide-react';
import { CopySuccess } from '../CopySuccess';
import { useLibrary } from '../GoalAttachments';
import {
  COPY_FIELDS,
  type CopyField,
  formatSelectedGoalsMarkdown,
  formatSingleGoalPlain,
  getSubtreeSelectionState,
  selectUncompletedIds,
  subtreeItems,
  toggleSubtreeSelection,
} from '../../engine/goalCopy';
import type { FocusTask as Task } from '../../types';
import { useGoalCopyAction } from './useGoalCopyAction';

export function CopyFieldsList({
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
              <input
                type="checkbox"
                data-tool="settings"
                checked={fields.includes(field)}
                disabled={unavailable}
                onChange={(e) =>
                  onChange(e.target.checked ? [...fields, field] : fields.filter((f) => f !== field))
                }
              />
              <span className="gt-copy-check" aria-hidden="true">
                <Check size={11} strokeWidth={3} />
              </span>
              <Icon size={14} />
              <span className="gt-copy-field-label">{field}</span>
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

export function CopyFieldsDisclosure({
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

export function GoalCopy({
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
  const { busy, copied, error: result, resetStatus, execute } = useGoalCopyAction();

  const usePlainSingle = !hasChildren || rangeMode === 'self';

  async function copy() {
    if (!usePlainSingle && !effectiveSelectedIds.length) return;
    await execute({
      fields,
      rootIds: [root],
      nodeTargets: (usePlainSingle ? [target.id] : effectiveSelectedIds).map((nodeId) => ({ goalId: root, nodeId })),
      fetchAttachments: library?.goalAttachments,
      buildText: (attachmentsByNode) =>
        usePlainSingle
          ? formatSingleGoalPlain(target, fields, attachmentsByNode?.get(target.id))
          : formatSelectedGoalsMarkdown({
              tasks,
              roots: [target],
              selectedIds: new Set(effectiveSelectedIds),
              fields,
              attachmentsByRoot: attachmentsByNode,
              childrenByParent,
            }),
    });
  }

  function selectRange(nextMode: CopyRangeMode) {
    resetStatus();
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
                      resetStatus();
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
          resetStatus();
          setFields(next);
        }}
      />
    </div>
  );
}
