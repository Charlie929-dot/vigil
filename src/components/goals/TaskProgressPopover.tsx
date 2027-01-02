import { useContext, useRef, useState } from 'react';
import { Check, CornerDownRight, Paperclip, Pencil, RotateCcw, SlidersHorizontal, StickyNote, Trash2, X } from 'lucide-react';
import type { FocusTask as Task, GoalNoteAttachment, TaskProgressRecord, TreeMode } from '../../types';
import type { Goal } from '../../engine/goals';
import {
  hasUnfinishedDescendants,
  previewTreeModeSwitch,
  TASK_TREE_MAX_BATCH_UNITS,
  TASK_TREE_MAX_TARGET_UNITS,
  TASK_TREE_NOTE_MAX_LENGTH,
  type NodeProgressStats,
  type TaskTreeStats,
} from '../../engine/taskTree';
import type { useGoals } from '../../engine/useGoals';
import {
  AttachmentPreviewContext,
  uploadGoalAttachmentFiles,
  useLibrary,
} from '../GoalAttachments';
import { AttachmentFilePreview } from '../AttachmentFilePreview';

type Goals = ReturnType<typeof useGoals>;

const progressTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
});

const QUICK_STEPS = [1, 2, 3, 5, 10];

export function TaskProgressRecorder({
  task,
  rootId,
  stats,
  goals,
  close,
}: {
  task: Task;
  rootId: string;
  stats: NodeProgressStats;
  goals: Goals;
  close: () => void;
}) {
  const api = useLibrary();
  const simulated = Boolean(useContext(AttachmentPreviewContext));
  const remaining = task.targetUnits !== undefined ? Math.max(0, task.targetUnits - stats.ownUnits) : TASK_TREE_MAX_BATCH_UNITS;
  const maxAllowed = Math.min(TASK_TREE_MAX_BATCH_UNITS, remaining);

  const [units, setUnits] = useState(1);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteMode, setNoteMode] = useState<'shared' | 'per-unit'>('shared');
  const [sharedNote, setSharedNote] = useState('');
  const [unitNotes, setUnitNotes] = useState<Record<number, string>>({});
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [uploadedAttachments, setUploadedAttachments] = useState<GoalNoteAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const recordIdRef = useRef(crypto.randomUUID());
  const requestIdRef = useRef(crypto.randomUUID());
  const fileInputRef = useRef<HTMLInputElement>(null);

  const quickOptions = QUICK_STEPS.filter((n) => n <= maxAllowed);
  const hasNoteContent =
    sharedNote.trim().length > 0 ||
    Object.values(unitNotes).some((v) => v.trim().length > 0);
  const hasAttachments = uploadedAttachments.length > 0 || stagedFiles.length > 0;

  async function commitUnits(nextUnits: number) {
    if (busy) return;
    if (!Number.isSafeInteger(nextUnits) || nextUnits < 1 || nextUnits > maxAllowed) {
      setError(
        task.targetUnits !== undefined
          ? `数量须为 1–${maxAllowed}（剩余上限 ${remaining}）`
          : `单次推进须为 1–${TASK_TREE_MAX_BATCH_UNITS}`,
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      let nextUploaded = [...uploadedAttachments];
      if (stagedFiles.length > 0) {
        if (!api?.goalAttachments) {
          setError('当前环境不支持上传附件，请移除附件后提交或在桌面端操作。');
          return;
        }
        const uploadRes = await uploadGoalAttachmentFiles({
          api,
          goalId: rootId,
          nodeId: task.id,
          progressId: recordIdRef.current,
          files: stagedFiles,
          defaultSource: 'pick',
          simulated,
          notify: true,
        });
        if (uploadRes.uploaded.length > 0) {
          const added = uploadRes.uploaded.map((item) => ({
            id: item.id,
            name: item.name,
            kind: item.kind,
          }));
          nextUploaded = [...nextUploaded, ...added];
          setUploadedAttachments(nextUploaded);
        }
        if (uploadRes.failed.length > 0) {
          const failedFiles = uploadRes.failed.map((f) => f.file).filter((f): f is File => !!f);
          setStagedFiles(failedFiles);
          setError(
            '附件上传失败，本次推进未写入，请重试：' +
              uploadRes.failed.map((f) => `${f.name}（${f.error}）`).join('；'),
          );
          return;
        }
        setStagedFiles([]);
      }

      const ok = await goals.dispatch({
        type: 'recordProgress',
        id: task.id,
        recordId: recordIdRef.current,
        clientRequestId: requestIdRef.current,
        units: nextUnits,
        ...(noteOpen && noteMode === 'shared' && sharedNote.trim() ? { note: sharedNote.trim() } : {}),
        ...(noteOpen && noteMode === 'per-unit' && nextUnits > 1 ? { unitNotes } : {}),
        ...(nextUploaded.length ? { attachments: nextUploaded } : {}),
      });
      if (ok) close();
      else setError(goals.error || '保存失败，请重试');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    void commitUnits(units);
  }

  return (
    <form className="gt-form tt-record-form" onSubmit={submit} data-popover-busy={busy || undefined}>
      <div className="tt-quick-pills" role="group" aria-label="快捷推进数量">
        {quickOptions.map((step) => (
          <button
            key={step}
            type="button"
            className="tt-quick-pill"
            aria-pressed={noteOpen && units === step}
            disabled={busy}
            onClick={() => {
              setError('');
              setUnits(step);
              if (!noteOpen && !hasAttachments) {
                void commitUnits(step);
              }
            }}
            data-tool="command"
          >
            +{step}
          </button>
        ))}
        {task.targetUnits !== undefined && remaining > 0 && !quickOptions.includes(remaining) && remaining <= TASK_TREE_MAX_BATCH_UNITS && (
          <button
            type="button"
            className="tt-quick-pill is-fill"
            aria-pressed={noteOpen && units === remaining}
            disabled={busy}
            onClick={() => {
              setError('');
              setUnits(remaining);
              if (!noteOpen && !hasAttachments) {
                void commitUnits(remaining);
              }
            }}
            data-tool="command"
          >
            +{remaining} 满额
          </button>
        )}
      </div>

      <div className="tt-record-compact-row">
        <label className="tt-custom-qty">
          <span>自定义</span>
          <input
            id="tt-qty-input"
            type="number"
            min={1}
            max={maxAllowed}
            value={units}
            disabled={busy}
            onChange={(e) => {
              setError('');
              setUnits(Number(e.target.value));
            }}
            data-tool="settings"
          />
        </label>

        <div className="tt-compact-tools">
          <button
            type="button"
            className="tt-tool-icon-btn"
            aria-expanded={noteOpen}
            aria-pressed={noteOpen || hasNoteContent}
            title={noteOpen ? '收起备注' : '添加推进备注'}
            aria-label={noteOpen ? '收起备注' : '添加推进备注'}
            disabled={busy}
            onClick={() => setNoteOpen((prev) => !prev)}
            data-tool="command"
          >
            <StickyNote size={14} />
            {hasNoteContent && <i className="tt-tool-dot" aria-hidden="true" />}
          </button>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            data-tool="protected"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              if (picked.length) setStagedFiles((prev) => [...prev, ...picked]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="tt-tool-icon-btn"
            aria-pressed={hasAttachments}
            disabled={busy || !api?.goalAttachments}
            title={!api?.goalAttachments ? '需在桌面端或开发预览中上传附件' : '为此推进批次添加独立附件'}
            aria-label="添加独立附件"
            onClick={() => fileInputRef.current?.click()}
            data-tool="command"
          >
            <Paperclip size={14} />
            {hasAttachments && <i className="tt-tool-dot" aria-hidden="true" />}
          </button>
        </div>

        <button type="submit" className="btn btn-primary btn-sm tt-record-submit" disabled={busy} data-tool="command">
          <Check size={13} />
          {busy ? '保存中…' : `+${Number.isSafeInteger(units) && units > 0 ? units : 0}`}
        </button>
      </div>

      {task.targetUnits !== undefined && (
        <small className="tt-qty-hint">
          当前 {stats.ownUnits}/{task.targetUnits} · 剩余 {remaining}
        </small>
      )}

      {noteOpen && (
        <div className="tt-note-drawer">
          {units > 1 && (
            <div className="tt-note-mode" role="group" aria-label="备注方式">
              <button
                type="button"
                aria-pressed={noteMode === 'shared'}
                disabled={busy}
                onClick={() => setNoteMode('shared')}
                data-tool="command"
              >
                共用备注
              </button>
              <button
                type="button"
                aria-pressed={noteMode === 'per-unit'}
                disabled={busy}
                onClick={() => setNoteMode('per-unit')}
                data-tool="command"
              >
                逐单元填写
              </button>
            </div>
          )}

          {noteMode === 'shared' || units <= 1 ? (
            <textarea
              rows={2}
              autoFocus
              maxLength={TASK_TREE_NOTE_MAX_LENGTH}
              placeholder="选填备注（记录本次推进内容或体会）"
              aria-label="推进备注"
              value={sharedNote}
              disabled={busy}
              onChange={(e) => setSharedNote(e.target.value)}
              data-tool="draft"
            />
          ) : (
            <div className="tt-unit-notes">
              {Array.from({ length: Math.min(units, 20) }, (_, idx) => {
                const unitIdx = idx + 1;
                return (
                  <label key={unitIdx} className="tt-unit-note-row">
                    <span>#{unitIdx}</span>
                    <input
                      type="text"
                      maxLength={TASK_TREE_NOTE_MAX_LENGTH}
                      placeholder={`第 ${unitIdx} 单元备注（选填）`}
                      value={unitNotes[unitIdx] ?? ''}
                      disabled={busy}
                      onChange={(e) =>
                        setUnitNotes((prev) => ({ ...prev, [unitIdx]: e.target.value }))
                      }
                      data-tool="settings"
                    />
                  </label>
                );
              })}
              {units > 20 && (
                <small className="tt-qty-hint">超过 20 单元时仅展示前 20 条逐项输入框，建议使用共用备注。</small>
              )}
            </div>
          )}
        </div>
      )}

      {hasAttachments && (
        <div className="tt-staged-list">
          {uploadedAttachments.map((att) => (
            <span key={att.id} className="tt-staged-chip is-uploaded">
              <Paperclip size={11} />
              {att.name}
            </span>
          ))}
          {stagedFiles.map((file, idx) => (
            <span key={`${file.name}-${idx}`} className="tt-staged-chip">
              <Paperclip size={11} />
              {file.name}
              <button
                type="button"
                aria-label={`移除 ${file.name}`}
                disabled={busy}
                onClick={() => setStagedFiles((prev) => prev.filter((_, i) => i !== idx))}
                data-tool="command"
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      {error && <small className="gt-note-error" role="alert">{error}</small>}
    </form>
  );
}

export function TaskProgressInspector({
  task,
  rootId,
  stats,
  treeStats,
  childrenTasks = [],
  goals,
  readOnly = false,
}: {
  task: Task;
  rootId: string;
  stats: NodeProgressStats;
  treeStats?: TaskTreeStats;
  childrenTasks?: Task[];
  goals: Goals;
  readOnly?: boolean;
}) {
  const [editingId, setEditingId] = useState<string>();
  const [editDraft, setEditDraft] = useState('');
  const [confirmUndoId, setConfirmUndoId] = useState<string>();
  const [previewItem, setPreviewItem] = useState<{ item: GoalNoteAttachment; progressId: string }>();
  const [editingCap, setEditingCap] = useState(false);
  const [capDraft, setCapDraft] = useState(task.targetUnits !== undefined ? String(task.targetUnits) : '');
  const [capError, setCapError] = useState('');
  const [busy, setBusy] = useState(false);

  const records = [...stats.records].reverse();
  const childSum = Math.max(0, stats.treeUnits - stats.ownUnits);

  async function saveCap(nextCapValue: string) {
    if (busy) return;
    const trimmed = nextCapValue.trim();
    let parsed: number | undefined;
    if (trimmed !== '') {
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n) || n < Math.max(1, stats.ownUnits) || n > TASK_TREE_MAX_TARGET_UNITS) {
        setCapError(`上限须为 ${Math.max(1, stats.ownUnits)}–${TASK_TREE_MAX_TARGET_UNITS} 的整数`);
        return;
      }
      parsed = n;
    }
    setBusy(true);
    setCapError('');
    try {
      const ok = await goals.dispatch({
        type: 'setNodeTarget',
        id: task.id,
        targetUnits: parsed,
      });
      if (ok) setEditingCap(false);
      else setCapError(goals.error || '未能更新上限');
    } finally {
      setBusy(false);
    }
  }

  async function saveNote(rec: TaskProgressRecord) {
    setBusy(true);
    try {
      const ok = await goals.dispatch({
        type: 'editProgressNote',
        id: task.id,
        recordId: rec.id,
        note: editDraft,
      });
      if (ok) setEditingId(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function confirmUndo(rec: TaskProgressRecord) {
    setBusy(true);
    try {
      const ok = await goals.dispatch({
        type: 'undoProgress',
        id: task.id,
        recordId: rec.id,
      });
      if (ok) setConfirmUndoId(undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tt-inspector" data-popover-busy={busy || undefined}>
      {previewItem && (
        <AttachmentFilePreview
          item={previewItem.item}
          goalId={rootId}
          nodeId={task.id}
          progressId={previewItem.progressId}
          close={() => setPreviewItem(undefined)}
        />
      )}
      <div className="tt-inspector-summary">
        <span>自身累计 <strong>{stats.ownUnits}</strong>{task.targetUnits !== undefined ? ` / ${task.targetUnits}` : ''}u</span>
        {childrenTasks.length > 0 && (
          <span>子项汇总 <strong>{childSum}</strong>u · 含子项 <strong>{stats.treeUnits}</strong>u</span>
        )}
        {stats.todayOwnUnits > 0 && <span>今日 <strong>+{stats.todayOwnUnits}</strong></span>}
        {!readOnly && !editingCap && (
          <button
            type="button"
            className="tt-inline-cap-btn"
            onClick={() => {
              setCapDraft(task.targetUnits !== undefined ? String(task.targetUnits) : '');
              setCapError('');
              setEditingCap(true);
            }}
            data-tool="command"
          >
            <SlidersHorizontal size={11} />
            {task.targetUnits !== undefined ? `上限 ${task.targetUnits}u` : '设上限'}
          </button>
        )}
      </div>

      {!readOnly && editingCap && (
        <form
          className="tt-inline-cap-form"
          onSubmit={(e) => {
            e.preventDefault();
            void saveCap(capDraft);
          }}
        >
          <input
            type="text"
            inputMode="numeric"
            autoFocus
            placeholder="留空为无上限"
            aria-label="调整目标上限"
            value={capDraft}
            disabled={busy}
            onChange={(e) => {
              setCapError('');
              setCapDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 6));
            }}
            data-tool="settings"
          />
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void saveCap('')} data-tool="command">
            无上限
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy} data-tool="command">
            保存
          </button>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setEditingCap(false)} data-tool="command">
            取消
          </button>
          {capError && <small className="gt-note-error" role="alert">{capError}</small>}
        </form>
      )}

      {childrenTasks.length > 0 && treeStats && (
        <div className="tt-inspector-children" aria-label="子任务包含汇总">
          <div className="tt-inspector-children-title">包含子任务（{childrenTasks.length}）</div>
          <ul>
            {childrenTasks.map((child) => {
              const cs = treeStats.byNode.get(child.id);
              const cOwn = cs?.ownUnits ?? 0;
              const cTree = cs?.treeUnits ?? cOwn;
              return (
                <li key={child.id}>
                  <CornerDownRight size={11} aria-hidden="true" />
                  <span className={'tt-ic-name' + (child.done ? ' is-done' : '')}>{child.name}</span>
                  <span className="tt-ic-val">
                    {cTree !== cOwn ? `含子项 ${cTree}u` : `${cOwn}${child.targetUnits !== undefined ? `/${child.targetUnits}` : ''}u`}
                    {child.done ? ' ✓' : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {records.length === 0 ? (
        <p className="gt-lib-empty">暂无推进记录，点右侧「+」直接 +1，长按可选更多数量与备注。</p>
      ) : (
        <div className="tt-inspector-list">
          {records.map((rec) => {
            const isEditing = editingId === rec.id;
            const isConfirmingUndo = confirmUndoId === rec.id;
            return (
              <div key={rec.id} className="tt-record-card">
                <div className="tt-record-head">
                  <span className="tt-record-badge">
                    {rec.kind === 'complete' && rec.units === 0 ? '封顶完成' : `+${rec.units} 单元`}
                  </span>
                  <time className="tt-record-date">
                    {rec.localDate} {progressTimeFmt.format(rec.at)}
                  </time>
                  {!readOnly && !isEditing && !isConfirmingUndo && (
                    <span className="tt-record-ops">
                      <button
                        type="button"
                        className="gt-icon"
                        title="编辑备注"
                        aria-label="编辑推进备注"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(rec.id);
                          setEditDraft(rec.note ?? '');
                        }}
                        data-tool="command"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        className="gt-icon"
                        title="撤销此批推进"
                        aria-label={`撤销此批推进（${rec.units} 单元）`}
                        disabled={busy}
                        onClick={() => setConfirmUndoId(rec.id)}
                        data-tool="command"
                      >
                        <RotateCcw size={12} />
                      </button>
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <div className="tt-record-edit">
                    <textarea
                      rows={2}
                      maxLength={TASK_TREE_NOTE_MAX_LENGTH}
                      value={editDraft}
                      disabled={busy}
                      onChange={(e) => setEditDraft(e.target.value)}
                      data-tool="draft"
                    />
                    <div className="tt-form-actions">
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setEditingId(undefined)} data-tool="command">
                        取消
                      </button>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void saveNote(rec)} data-tool="command">
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {rec.note && <div className="tt-record-note">{rec.note}</div>}
                    {rec.unitNotes && (
                      <ul className="tt-record-unit-notes">
                        {Object.entries(rec.unitNotes).map(([k, v]) => (
                          <li key={k}><strong>#{k}</strong> {v}</li>
                        ))}
                      </ul>
                    )}
                  </>
                )}

                {rec.attachments && rec.attachments.length > 0 && (
                  <div className="tt-record-atts">
                    {rec.attachments.map((att) => (
                      <button
                        key={att.id}
                        type="button"
                        className="tt-att-chip"
                        onClick={() => setPreviewItem({ item: att, progressId: rec.id })}
                        data-tool="command"
                      >
                        <Paperclip size={11} />
                        <span>{att.name}</span>
                      </button>
                    ))}
                  </div>
                )}

                {isConfirmingUndo && (
                  <div className="tt-undo-confirm" role="alert">
                    <span>
                      确认整批撤销这 <strong>{rec.units > 0 ? `${rec.units} 单元` : '封顶记录'}</strong>？
                      {rec.units > 0 ? ' 若导致未满额，将自动重开受影响的已完成节点。' : ''}
                    </span>
                    <div className="tt-form-actions">
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setConfirmUndoId(undefined)} data-tool="command">
                        取消
                      </button>
                      <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void confirmUndo(rec)} data-tool="command">
                        <Trash2 size={12} />
                        确认整批撤销
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function TreeModeSwitchPopover({
  goal,
  targetMode,
  goals,
  close,
}: {
  goal: Goal;
  targetMode: TreeMode;
  goals: Goals;
  close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const preview = previewTreeModeSwitch(goal, targetMode);

  async function confirm() {
    if (!preview.allowed || busy) return;
    setBusy(true);
    try {
      const ok = await goals.dispatch({ type: 'switchTreeMode', id: goal.id, mode: targetMode });
      if (ok) close();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gt-form tt-switch-popover">
      {!preview.allowed ? (
        <div className="tt-switch-blocked" role="alert">
          <strong>暂不支持切换</strong>
          <p>{preview.reason}</p>
        </div>
      ) : (
        <div className="tt-switch-preview">
          <strong>{targetMode === 'task' ? '将整棵树切换为任务树' : '将整棵树切换为目标树'}</strong>
          <ul>
            <li>保留全部 {preview.nodeCount} 个节点的 ID、顺序、备注、附件与历史记录。</li>
            {targetMode === 'task' ? (
              <>
                {preview.pausedScheduleCount > 0 && (
                  <li>暂停 {preview.pausedScheduleCount} 项原有排期与 {preview.pausedReminderCount} 项提醒（保留原设置）。</li>
                )}
                {preview.completedCount > 0 && (
                  <li>已完成的 {preview.completedCount} 项保持完成状态，不会伪造今日推进贡献。</li>
                )}
                {preview.existingRecordCount > 0 && (
                  <li>将恢复此前保留的 {preview.existingRecordCount} 条推进记录。</li>
                )}
              </>
            ) : (
              <>
                {preview.existingRecordCount > 0 && (
                  <li>已有 {preview.existingRecordCount} 条推进记录将保留为可查历史，再次切回任务树时恢复。</li>
                )}
                {preview.futureReminderCount > 0 && (
                  <li>将恢复 {preview.futureReminderCount} 项未来提醒。</li>
                )}
                {preview.skippedPastReminderCount > 0 && (
                  <li>已过期的 {preview.skippedPastReminderCount} 项旧提醒不会补发。</li>
                )}
              </>
            )}
          </ul>
        </div>
      )}
      <div className="tt-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={close} data-tool="command">
          {preview.allowed ? '取消' : '知道了'}
        </button>
        {preview.allowed && (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void confirm()} data-tool="command">
            {busy ? '切换中…' : '确认切换'}
          </button>
        )}
      </div>
    </div>
  );
}

export function TaskNodeFinishPopover({
  task,
  items,
  stats,
  goals,
  close,
}: {
  task: Task;
  items: Task[];
  stats: NodeProgressStats;
  goals: Goals;
  close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const hasOpenKids = hasUnfinishedDescendants(items, task.id);
  const isQuantitative = task.targetUnits !== undefined;
  const isEarly = isQuantitative && stats.ownUnits < task.targetUnits!;

  async function confirm() {
    if (hasOpenKids || busy) return;
    setBusy(true);
    try {
      const ok = await goals.dispatch({
        type: 'completeTaskNode',
        id: task.id,
        confirmEarly: true,
      });
      if (ok) close();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gt-form tt-switch-popover">
      {hasOpenKids ? (
        <div className="tt-switch-blocked" role="alert">
          <strong>存在未完成的后代节点</strong>
          <p>请先完成或处理全部未完成的子节点，再结束「{task.name}」。</p>
        </div>
      ) : (
        <div className="tt-switch-preview">
          <strong>{isEarly ? '确认提前结束？' : !task.parentId ? '确认结束整棵任务树？' : '确认完成此任务？'}</strong>
          <p>
            {stats.ownUnits === 0
              ? '当前投入为 0，完成时将记 1 单元。'
              : isEarly
                ? `当前实际投入 ${stats.ownUnits}/${task.targetUnits} 单元，将按实际量封顶完成，不补齐差额。`
                : `当前已投入 ${stats.ownUnits} 单元，将直接封顶完成（不重复加量）。`}
          </p>
        </div>
      )}
      <div className="tt-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={close} data-tool="command">
          {hasOpenKids ? '知道了' : '取消'}
        </button>
        {!hasOpenKids && (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void confirm()} data-tool="command">
            {busy ? '处理中…' : '确认结束'}
          </button>
        )}
      </div>
    </div>
  );
}

export function TaskNodeReopenPopover({
  task,
  stats,
  goals,
  close,
}: {
  task: Task;
  stats: NodeProgressStats;
  goals: Goals;
  close: () => void;
}) {
  const isFullQuota = task.targetUnits !== undefined && stats.ownUnits >= task.targetUnits;
  const [newCap, setNewCap] = useState(String((task.targetUnits ?? stats.ownUnits) + 1));
  const [busy, setBusy] = useState(false);

  async function submit(removeCap: boolean) {
    setBusy(true);
    try {
      const ok = await goals.dispatch({
        type: 'reopenTaskNode',
        id: task.id,
        ...(removeCap ? { removeCap: true } : isFullQuota ? { newTargetUnits: Number(newCap) } : {}),
      });
      if (ok) close();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gt-form tt-switch-popover">
      <div className="tt-switch-preview">
        <strong>重新打开「{task.name}」</strong>
        <p>重开将保留全部已有投入（当前自身 {stats.ownUnits} 单元）。</p>
        {isFullQuota && (
          <label className="tt-cap-input-row">
            <span>已达上限（{task.targetUnits}），请输入新上限：</span>
            <input
              type="number"
              min={stats.ownUnits + 1}
              value={newCap}
              disabled={busy}
              onChange={(e) => setNewCap(e.target.value)}
              data-tool="settings"
            />
          </label>
        )}
      </div>
      <div className="tt-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={close} data-tool="command">
          取消
        </button>
        {isFullQuota && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void submit(true)} data-tool="command">
            改为无上限并重开
          </button>
        )}
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void submit(false)} data-tool="command">
          {isFullQuota ? '提高上限并重开' : '确认重开'}
        </button>
      </div>
    </div>
  );
}
