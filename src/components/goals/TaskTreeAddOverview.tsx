import { CalendarDays, Check, CornerDownRight, Layers, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { closeDialog, showDialog } from '../dialogLifecycle';
import {
  parseTaskUnitTag,
  TASK_TREE_MAX_TARGET_UNITS,
  type TaskTreeDraftNode,
} from '../../engine/taskTree';

export interface TaskTreeOverviewConfirmPayload {
  nodes: { id: string; name: string; parentIndex?: number; targetUnits?: number }[];
  deadline?: string;
  ordered?: boolean;
  reopenParent?: boolean;
}

interface EditableRow {
  tempId: string;
  name: string;
  depth: number;
  parentTempId?: string;
  capInput: string;
}

const QUICK_CAPS = [3, 5, 8];

function toEditableRows(initialNodes: TaskTreeDraftNode[]): EditableRow[] {
  return initialNodes.map((node) => ({
    tempId: node.tempId,
    name: node.name,
    depth: node.depth,
    parentTempId: node.parentIndex !== undefined ? initialNodes[node.parentIndex]?.tempId : undefined,
    capInput: node.targetUnits !== undefined ? String(node.targetUnits) : '',
  }));
}

export function TaskTreeAddOverview({
  open,
  mode,
  parentName,
  parentDone = false,
  initialNodes,
  initialDeadline = '',
  initialOrdered = false,
  busy = false,
  error = '',
  onCancel,
  onConfirm,
}: {
  open: boolean;
  mode: 'new-tree' | 'subtasks';
  parentName?: string;
  parentDone?: boolean;
  initialNodes: TaskTreeDraftNode[];
  initialDeadline?: string;
  initialOrdered?: boolean;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: (payload: TaskTreeOverviewConfirmPayload) => Promise<void> | void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const [rows, setRows] = useState<EditableRow[]>(() => toEditableRows(initialNodes));
  const [deadline, setDeadline] = useState(initialDeadline);
  const [ordered, setOrdered] = useState(initialOrdered);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!open) return;
    setRows(toEditableRows(initialNodes));
    setDeadline(initialDeadline);
    setOrdered(initialOrdered);
    setLocalError('');
  }, [open, initialNodes, initialDeadline, initialOrdered]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      showDialog(dialog, 'modal');
      requestAnimationFrame(() => confirmBtnRef.current?.focus({ preventScroll: true }));
    } else {
      closeDialog(dialog);
    }
    return () => {
      closeDialog(dialog);
    };
  }, [open]);

  if (!open) return null;

  const hasChildIds = new Set(rows.map((r) => r.parentTempId).filter((id): id is string => !!id));
  const cappedCount = rows.filter((r) => r.capInput.trim() !== '').length;

  function updateRow(tempId: string, patch: Partial<EditableRow>) {
    setLocalError('');
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? { ...r, ...patch } : r)));
  }

  function removeRow(tempId: string) {
    setLocalError('');
    setRows((prev) => {
      if (prev.length <= 1) return prev;
      const removing = new Set<string>([tempId]);
      // Also remove descendants of removed row so hierarchy stays valid
      let grew = true;
      while (grew) {
        grew = false;
        for (const r of prev) {
          if (r.parentTempId && removing.has(r.parentTempId) && !removing.has(r.tempId)) {
            removing.add(r.tempId);
            grew = true;
          }
        }
      }
      const next = prev.filter((r) => !removing.has(r.tempId));
      return next.length ? next : prev;
    });
  }

  function appendBlankRow() {
    setLocalError('');
    setRows((prev) => [
      ...prev,
      {
        tempId: crypto.randomUUID(),
        name: '',
        depth: mode === 'new-tree' && prev.length > 0 ? 1 : 0,
        parentTempId: mode === 'new-tree' && prev.length > 0 ? prev[0].tempId : undefined,
        capInput: '',
      },
    ]);
  }

  function applyCapAll(value: string) {
    setLocalError('');
    setRows((prev) => prev.map((r) => ({ ...r, capInput: value })));
  }

  async function handleConfirm(reopenParent = false) {
    if (busy) return;
    const indexByTempId = new Map<string, number>();
    const out: TaskTreeOverviewConfirmPayload['nodes'] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const parsed = parseTaskUnitTag(r.name);
      const cleanName = parsed.name.trim();
      if (!cleanName) {
        setLocalError(`第 ${i + 1} 项任务名称不能为空`);
        return;
      }
      if (cleanName.length > 500) {
        setLocalError(`第 ${i + 1} 项任务名称不能超过 500 字`);
        return;
      }
      const capStr = r.capInput.trim();
      let targetUnits: number | undefined = parsed.targetUnits;
      if (capStr !== '') {
        const n = Number(capStr);
        if (!Number.isSafeInteger(n) || n < 1 || n > TASK_TREE_MAX_TARGET_UNITS) {
          setLocalError(`「${cleanName}」的上限须为 1–${TASK_TREE_MAX_TARGET_UNITS} 的整数`);
          return;
        }
        targetUnits = n;
      }
      const parentIndex = r.parentTempId ? indexByTempId.get(r.parentTempId) : undefined;
      indexByTempId.set(r.tempId, out.length);
      out.push({
        id: crypto.randomUUID(),
        name: cleanName,
        ...(parentIndex !== undefined ? { parentIndex } : {}),
        ...(targetUnits !== undefined ? { targetUnits } : {}),
      });
    }

    await onConfirm({
      nodes: out,
      ...(mode === 'new-tree' ? { deadline: deadline || undefined } : {}),
      ...(mode === 'subtasks' ? { ordered, reopenParent } : {}),
    });
  }

  const shownError = localError || error;

  return (
    <dialog
      ref={dialogRef}
      className="tt-overview-dialog"
      data-tool="command"
      aria-label={mode === 'new-tree' ? '新建任务树总览设置' : '添加子任务总览设置'}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onCancel();
      }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void handleConfirm(parentDone);
        }
      }}
    >
      <div className="tt-ov-shell">
        <header className="tt-ov-head">
          <div className="tt-ov-head-title">
            <span className="tt-ov-head-icon" aria-hidden="true">
              <Layers size={15} />
            </span>
            <div>
              <h3>{mode === 'new-tree' ? '任务总览 · 设置单元上限' : '子任务总览 · 设置单元上限'}</h3>
              <p>
                {mode === 'subtasks' && parentName ? (
                  <>将添加到「<strong>{parentName}</strong>」下 · </>
                ) : null}
                支持 <code>[8u]</code> 文本预设，留空为无上限，后续可在任务上随时调整
              </p>
            </div>
          </div>
          <button
            type="button"
            className="gt-icon"
            aria-label="关闭总览窗口"
            disabled={busy}
            onClick={onCancel}
            data-tool="command"
          >
            <X size={15} />
          </button>
        </header>

        <div className="tt-ov-meta-bar">
          {mode === 'new-tree' && (
            <div className="tt-ov-deadline-group">
              <label className="goal-day-picker" data-selected={!!deadline} title="整体截止日期（选填）">
                <CalendarDays size={13} />
                {deadline ? `截止 ${deadline.slice(5).replace('-', '/')}` : '整体截止日期'}
                <input
                  type="date"
                  aria-label="整体截止日期"
                  disabled={busy}
                  value={deadline}
                  onChange={(e) => setDeadline(e.target.value)}
                  data-tool="settings"
                />
              </label>
              {deadline && (
                <button
                  type="button"
                  className="tt-ov-clear-date"
                  title="清除截止日期"
                  aria-label="清除截止日期"
                  disabled={busy}
                  onClick={() => setDeadline('')}
                  data-tool="command"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )}
          {mode === 'subtasks' && (
            <label className="tt-ov-ordered-toggle">
              <input
                type="checkbox"
                checked={ordered}
                disabled={busy}
                onChange={(e) => setOrdered(e.target.checked)}
                data-tool="settings"
              />
              <span>按顺序编号</span>
            </label>
          )}
          {rows.length > 1 && (
            <div className="tt-ov-batch-caps" role="group" aria-label="批量设上限">
              <span>全部设为</span>
              <button type="button" disabled={busy} onClick={() => applyCapAll('')} data-tool="command">无上限</button>
              {QUICK_CAPS.map((n) => (
                <button key={n} type="button" disabled={busy} onClick={() => applyCapAll(String(n))} data-tool="command">
                  {n}u
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="tt-ov-list" role="list" aria-label="待添加任务单元">
          {rows.map((row, idx) => {
            const isParent = hasChildIds.has(row.tempId);
            const capTrim = row.capInput.trim();
            return (
              <div
                key={row.tempId}
                role="listitem"
                className={'tt-ov-row' + (isParent ? ' is-parent' : '') + (row.depth > 0 ? ' is-child' : '')}
                style={{ '--ov-depth': Math.min(row.depth, 6) } as React.CSSProperties}
              >
                <div className="tt-ov-row-main">
                  {row.depth > 0 && (
                    <span className="tt-ov-branch-icon" aria-hidden="true">
                      <CornerDownRight size={13} />
                    </span>
                  )}
                  <input
                    type="text"
                    className="tt-ov-name-input"
                    aria-label={`任务 ${idx + 1} 名称`}
                    placeholder="输入任务名称（可含 [8u]）"
                    maxLength={500}
                    value={row.name}
                    disabled={busy}
                    onChange={(e) => updateRow(row.tempId, { name: e.target.value })}
                    onBlur={() => {
                      const parsed = parseTaskUnitTag(row.name);
                      if (parsed.targetUnits !== undefined && parsed.name !== row.name) {
                        updateRow(row.tempId, {
                          name: parsed.name,
                          capInput: String(parsed.targetUnits),
                        });
                      }
                    }}
                    data-tool="settings"
                  />
                  {isParent && <span className="tt-ov-parent-tag">含子项</span>}
                </div>

                <div className="tt-ov-cap-ctrl" role="group" aria-label={`${row.name || `任务 ${idx + 1}`} 单元上限`}>
                  <button
                    type="button"
                    className="tt-ov-cap-pill"
                    aria-pressed={capTrim === ''}
                    disabled={busy}
                    onClick={() => updateRow(row.tempId, { capInput: '' })}
                    data-tool="command"
                  >
                    无上限
                  </button>
                  {QUICK_CAPS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className="tt-ov-cap-pill"
                      aria-pressed={capTrim === String(n)}
                      disabled={busy}
                      onClick={() => updateRow(row.tempId, { capInput: String(n) })}
                      data-tool="command"
                    >
                      {n}u
                    </button>
                  ))}
                  <label className="tt-ov-cap-custom" data-active={capTrim !== '' && !QUICK_CAPS.includes(Number(capTrim)) || undefined}>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label={`${row.name || `任务 ${idx + 1}`} 自定义上限`}
                      placeholder="数量"
                      value={row.capInput}
                      disabled={busy}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 6);
                        updateRow(row.tempId, { capInput: digits });
                      }}
                      data-tool="settings"
                    />
                    <span>u</span>
                  </label>
                  {rows.length > 1 && (
                    <button
                      type="button"
                      className="tt-ov-row-del"
                      title="移除此项"
                      aria-label={`移除 ${row.name || `第 ${idx + 1} 项`}`}
                      disabled={busy}
                      onClick={() => removeRow(row.tempId)}
                      data-tool="command"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {parentDone && mode === 'subtasks' && (
          <div className="tt-ov-warn" role="status">
            父节点「{parentName}」当前已封顶，确认添加时将自动重新打开它（保留全部已有投入）。
          </div>
        )}

        {shownError && <small className="gt-note-error" role="alert">{shownError}</small>}

        <footer className="tt-ov-foot">
          <div className="tt-ov-foot-left">
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || rows.length >= 300}
              onClick={appendBlankRow}
              data-tool="command"
            >
              <Plus size={13} />
              新增单元
            </button>
            <span className="tt-ov-summary">
              共 <strong>{rows.length}</strong> 项{cappedCount > 0 ? ` · ${cappedCount} 项已设上限` : ' · 均无上限'}
            </span>
          </div>
          <div className="tt-ov-foot-right">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel} data-tool="command">
              取消
            </button>
            <button
              ref={confirmBtnRef}
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleConfirm(parentDone)}
              data-tool="command"
            >
              <Check size={13} />
              {busy ? '添加中…' : parentDone && mode === 'subtasks' ? '重开并确认添加' : `确认添加 (${rows.length})`}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
