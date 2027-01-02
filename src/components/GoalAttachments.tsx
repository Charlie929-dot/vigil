import { createContext, useContext, useEffect, useState, useRef, type MouseEvent } from 'react';
import { AttachmentFilePreview } from './AttachmentFilePreview';
import { inTour } from '../engine/tourFrame';
import {
  ArrowLeft,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  History,
  Image as ImageIcon,
  Link2,
  Paperclip,
  Pencil,
  RotateCcw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import type { Attachment, AttachmentAPI, AttachmentRequest, AttachmentVersion } from '../goalAttachments';

export const ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_BYTES = ATTACHMENT_MAX_BYTES;
const changeListeners = new Set<(key: string) => void>();

export function attachmentChangeKey(goalId: string, nodeId?: string, progressId?: string) {
  return JSON.stringify([goalId, nodeId || goalId, progressId ?? null]);
}

export function notifyChanged(goalId: string, nodeId?: string, progressId?: string) {
  const key = attachmentChangeKey(goalId, nodeId, progressId);
  for (const fn of changeListeners) fn(key);
}

export const AttachmentPreviewContext = createContext<AttachmentAPI | undefined>(undefined);
export function useLibrary() {
  const preview = useContext(AttachmentPreviewContext);
  return preview ?? (inTour || typeof window === 'undefined' ? undefined : window.vigilDesktop);
}

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error:\s*/i, '').trim() || '操作失败，请重试';
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function hasPngHeader(bytes: Uint8Array): boolean {
  return bytes.length >= PNG_MAGIC.length && PNG_MAGIC.every((b, i) => bytes[i] === b);
}

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.name);
}

async function readAsBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function imageToPngBase64(file: File): Promise<string> {
  if (!file.size) throw new Error('剪贴板图片为空，请重新复制截图');
  if (file.size > MAX_BYTES) throw new Error('截图超过 16 MiB');
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (hasPngHeader(head)) return readAsBase64(file);
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法解析剪贴板中的图片，请尝试粘贴 PNG 截图'));
      el.src = objectUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    if (!canvas.width || !canvas.height) throw new Error('无法解析剪贴板中的图片尺寸');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器无法转换该图片格式');
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('图片转换为 PNG 失败'))), 'image/png');
    });
    if (pngBlob.size > MAX_BYTES) throw new Error('转换后的截图超过 16 MiB');
    return readAsBase64(pngBlob);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function extractTransferFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.files?.length) {
    for (let i = 0; i < data.files.length; i++) {
      const f = data.files[i];
      if (f) files.push(f);
    }
  }
  if (!files.length && data.items?.length) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  return files;
}

export type UploadGoalAttachmentInput =
  | File
  | { file: File; source?: 'drop' | 'paste' | 'pick'; name?: string }
  | { nativeClipboard: true; name?: string; source?: 'paste' };

export interface UploadGoalAttachmentFailure {
  file?: File;
  name: string;
  error: string;
}

export interface UploadGoalAttachmentResult {
  uploaded: Attachment[];
  failed: UploadGoalAttachmentFailure[];
}

export async function uploadGoalAttachmentFiles(params: {
  api: Pick<Partial<AttachmentAPI>, 'goalAttachments' | 'dropGoalAttachment'>;
  goalId: string;
  nodeId?: string;
  progressId?: string;
  files: ReadonlyArray<UploadGoalAttachmentInput>;
  defaultSource?: 'drop' | 'paste' | 'pick';
  simulated?: boolean;
  isCancelled?: () => boolean;
  onUploaded?: (item: Attachment, index: number) => void;
  onProgress?: (index: number, total: number, label: string) => void;
  notify?: boolean;
}): Promise<UploadGoalAttachmentResult> {
  const {
    api,
    goalId,
    nodeId,
    progressId,
    files,
    defaultSource = 'drop',
    isCancelled,
    onProgress,
    notify = true,
  } = params;
  const scope = { ...(nodeId ? { nodeId } : {}), ...(progressId ? { progressId } : {}) };

  const uploaded: Attachment[] = [];
  const failed: UploadGoalAttachmentFailure[] = [];

  if (!api.goalAttachments) {
    for (const raw of files) {
      const file = raw instanceof File ? raw : 'file' in raw ? raw.file : undefined;
      const label = (raw instanceof File ? raw.name : raw.name ?? file?.name) || '截图';
      failed.push({ file, name: label, error: '当前环境不支持上传附件' });
    }
    return { uploaded, failed };
  }

  for (let i = 0; i < files.length; i++) {
    if (isCancelled?.()) break;
    const recordUpload = (item: Attachment) => {
      uploaded.push(item);
      params.onUploaded?.(item, i);
    };
    const raw = files[i];
    const isNativeClipboard = !(raw instanceof File) && 'nativeClipboard' in raw && raw.nativeClipboard === true;
    const file = raw instanceof File ? raw : 'file' in raw ? raw.file : undefined;
    const source = raw instanceof File ? defaultSource : (raw.source ?? defaultSource);
    const label = (raw instanceof File ? raw.name : raw.name ?? file?.name) || '截图';

    onProgress?.(i, files.length, label);

    try {
      if (isNativeClipboard) throw new Error('未能保留截图，请重新粘贴或选择文件');
      if (!file) continue;

      if (source === 'paste' && isImageFile(file)) {
        const data = await imageToPngBase64(file);
        if (isCancelled?.()) break;
        const res = await api.goalAttachments({ goalId, ...scope, action: 'screenshot', name: file.name || undefined, data });
        if (res.item) recordUpload(res.item);
      } else {
        if (file.size > MAX_BYTES) throw new Error('单个文件不能超过 16 MiB');
        if (api.dropGoalAttachment) {
          const res = await api.dropGoalAttachment(goalId, file, scope);
          if (isCancelled?.()) break;
          if (res.item) recordUpload(res.item);
        } else {
          const data = await readAsBase64(file);
          if (isCancelled?.()) break;
          const res = await api.goalAttachments({ goalId, ...scope, action: 'upload', name: file.name || '未命名文件', data });
          if (res.item) recordUpload(res.item);
        }
      }
    } catch (err) {
      failed.push({ file, name: label, error: formatError(err) });
    }
  }

  if (notify && uploaded.length > 0 && !isCancelled?.()) {
    notifyChanged(goalId, nodeId, progressId);
  }

  return { uploaded, failed };
}

function KindIcon({ kind }: { kind: Attachment['kind'] }) {
  if (kind === 'folder') return <Folder size={14} />;
  if (kind === 'screenshot') return <ImageIcon size={14} />;
  if (kind === 'url') return <Link2 size={14} />;
  return <FileText size={14} />;
}

export function AttachmentButton({
  goalId,
  nodeId,
  progressId,
  name,
  active,
  onClick,
}: {
  goalId: string;
  nodeId?: string;
  progressId?: string;
  name: string;
  child?: boolean;
  active?: boolean;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const api = useLibrary();
  const [count, setCount] = useState(0);
  const resolvedNodeId = nodeId || goalId;
  useEffect(() => {
    let live = true;
    const expectedKey = attachmentChangeKey(goalId, resolvedNodeId, progressId);
    const load = () => {
      api?.goalAttachments?.({
        goalId,
        nodeId: resolvedNodeId,
        ...(progressId ? { progressId } : {}),
        action: 'list',
      }).then(r => {
        if (live) setCount(r.items?.filter(i => !i.removed).length ?? 0);
      }).catch(() => {});
    };
    load();
    const onChange = (changedKey: string) => {
      if (changedKey === expectedKey) load();
    };
    changeListeners.add(onChange);
    return () => {
      live = false;
      changeListeners.delete(onChange);
    };
  }, [api, goalId, resolvedNodeId, progressId]);

  const base = '附件';
  return (
    <button
      className="gt-icon gt-att"
      data-dev-owner={import.meta.env.DEV ? resolvedNodeId : undefined}
      title={count ? `${base} · ${count} 项` : base}
      aria-label={`${base} ${name}`}
      aria-expanded={active || undefined}
      data-set={count > 0 || undefined}
      onClick={onClick} data-tool="state"
    >
      <Paperclip size={14} />
      <span>{count ? `附件 ${count}` : '附件'}</span>
    </button>
  );
}

export function GoalAttachments({
  goalId,
  nodeId,
  progressId,
  peers,
}: {
  goalId: string;
  nodeId?: string;
  progressId?: string;
  peers?: string[];
}) {
  const api = useLibrary();
  const simulated = useContext(AttachmentPreviewContext);
  const resolvedNodeId = nodeId || goalId;
  const scope = { nodeId: resolvedNodeId, ...(progressId ? { progressId } : {}) };
  const [preview, setPreview] = useState<Attachment>();
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [items, setItems] = useState<Attachment[]>([]);
  const [path, setPath] = useState<Attachment[]>([]);
  const [history, setHistory] = useState<{ item: Attachment; versions: AttachmentVersion[]; next?: number }>();
  const [message, setMessage] = useState('');
  const [isError, setIsError] = useState(false);
  const [progress, setProgress] = useState('');
  const [query, setQuery] = useState('');
  const [showRemoved, setShowRemoved] = useState(false);
  const [showUrl, setShowUrl] = useState(false);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const pasteHandlerRef = useRef<(e: ClipboardEvent) => void>(() => {});
  const ticket = useRef(0);
  const folder = path.at(-1)?.id;

  useEffect(() => {
    setItems([]);
    setHasNext(false);
    setMessage('');
    setIsError(false);
    const n = ++ticket.current;
    api?.goalAttachments?.({ goalId, ...scope, action: 'list', attachmentId: folder, offset: page }).then(r => {
      if (n === ticket.current) {
        setItems(r.items ?? []);
        setHasNext(r.eof === false);
      }
    }).catch(e => {
      if (n === ticket.current) {
        setIsError(true);
        setMessage(formatError(e));
      }
    });
    return () => { ++ticket.current; };
  }, [api, goalId, resolvedNodeId, progressId, folder, page]);

  useEffect(() => {
    if (showUrl) urlInputRef.current?.focus();
  }, [showUrl]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => pasteHandlerRef.current(e);
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);

  if (!api?.goalAttachments) {
    return <p className="gt-lib-empty">请在桌面端打开附件。</p>;
  }

  async function refresh(n: number) {
    if (!api?.goalAttachments) return;
    const result = await api.goalAttachments({ goalId, ...scope, action: 'list', attachmentId: folder, offset: page });
    if (ticket.current === n) {
      setItems(result.items ?? []);
      setHasNext(result.eof === false);
      if (!folder) notifyChanged(goalId, resolvedNodeId, progressId);
    }
  }

  async function run(action: AttachmentRequest['action'], item?: Attachment, revision?: string) {
    if (busy || !api?.goalAttachments) return;
    const n = ++ticket.current;
    setBusy(true);
    setMessage('');
    setIsError(false);
    setProgress('');
    try {
      const r = await api.goalAttachments({
        goalId,
        ...scope,
        action,
        attachmentId: item?.id,
        baseRevision: item?.revision,
        revision,
        url: action === 'url' ? url.trim() : undefined,
        offset: action === 'history' ? history?.next : undefined,
      });
      if (ticket.current !== n) return;
      if (item && r.versions) {
        setHistory({
          item,
          versions: [...(history?.versions ?? []), ...r.versions],
          next: r.eof === false ? r.offset : undefined,
        });
        return;
      }
      if (r.diff !== undefined) {
        setMessage(r.diff);
        return;
      }
      if (action === 'url') {
        setUrl('');
        setShowUrl(false);
      }
      if (action === 'open' && simulated) setMessage('当前会话中的资料 · ' + item?.name);
      setHistory(undefined);
      await refresh(n);
    } catch (e) {
      if (ticket.current === n) {
        setIsError(true);
        setMessage(formatError(e));
      }
    } finally {
      if (ticket.current === n) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  async function importFiles(files: File[], source: 'drop' | 'paste') {
    if (busy || !api?.goalAttachments || !files.length) return;
    if (folder || history) {
      setIsError(true);
      setMessage('请先返回附件根目录后再拖入或粘贴。');
      return;
    }
    const n = ++ticket.current;
    setBusy(true);
    setMessage('');
    setIsError(false);
    try {
      const { uploaded, failed } = await uploadGoalAttachmentFiles({
        api,
        goalId,
        nodeId: resolvedNodeId,
        progressId,
        files,
        defaultSource: source,
        simulated: Boolean(simulated),
        isCancelled: () => ticket.current !== n,
        onProgress: (index, total, label) => {
          setProgress(total > 1 ? `正在添加 (${index + 1}/${total})…` : `正在添加 ${label}…`);
        },
        notify: false,
      });
      if (ticket.current !== n) return;
      await refresh(n);
      if (failed.length) {
        setIsError(true);
        const lines = failed.map(f => `${f.name}：${f.error}`);
        setMessage((uploaded.length ? `已添加 ${uploaded.length} 项，以下失败：\n` : '') + lines.join('\n'));
      }
    } catch (e) {
      if (ticket.current === n) {
        setIsError(true);
        setMessage(formatError(e));
      }
    } finally {
      if (ticket.current === n) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  async function pasteNativeClipboard() {
    if (busy || !api?.goalAttachments || simulated) return;
    if (folder || history) {
      setIsError(true);
      setMessage('请先返回附件根目录后再拖入或粘贴。');
      return;
    }
    const n = ++ticket.current;
    setBusy(true);
    setMessage('');
    setIsError(false);
    setProgress('正在读取剪贴板截图…');
    try {
      const res = await api.goalAttachments({ goalId, ...scope, action: 'screenshot' });
      if (ticket.current !== n) return;
      if (res.item) await refresh(n);
    } catch (e) {
      if (ticket.current === n) {
        setIsError(true);
        setMessage(formatError(e));
      }
    } finally {
      if (ticket.current === n) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  pasteHandlerRef.current = (e: ClipboardEvent) => {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    const inEditable = Boolean(target && (['INPUT', 'TEXTAREA'].includes(target.tagName) || target.isContentEditable));
    const files = extractTransferFiles(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      void importFiles(files, 'paste');
      return;
    }
    if (inEditable) return;
    const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
    if (!folder && !history && /^https?:\/\/\S+$/i.test(text)) {
      e.preventDefault();
      setShowUrl(true);
      setUrl(text);
      return;
    }
    if (!text && !simulated && !folder && !history) {
      e.preventDefault();
      void pasteNativeClipboard();
    }
  };

  const activeItems = items.filter(i => !i.removed);
  const removedItems = items.filter(i => i.removed);
  const pool = showRemoved ? removedItems : activeItems;
  const trimmedQuery = query.trim().toLowerCase();
  const visible = trimmedQuery
    ? pool.filter(i => i.name.toLowerCase().includes(trimmedQuery))
    : pool;
  const showSearch = activeItems.length >= 4 || Boolean(trimmedQuery);

  return (
    <div
      ref={rootRef}
      className={'gt-form gt-library' + (dragging ? ' is-dragging' : '')}
      tabIndex={-1}
      data-popover-busy={busy ? 'true' : undefined}
      onDragEnter={e => {
        e.preventDefault();
        dragDepth.current++;
        if (!folder && !history) setDragging(true);
      }}
      onDragOver={e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={e => {
        e.preventDefault();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={e => {
        e.preventDefault();
        e.stopPropagation();
        dragDepth.current = 0;
        setDragging(false);
        const files = extractTransferFiles(e.dataTransfer);
        if (files.length) void importFiles(files, 'drop');
      }}
    >
      {preview && <AttachmentFilePreview item={preview} goalId={goalId} nodeId={resolvedNodeId} progressId={progressId} close={() => setPreview(undefined)} />}
      {dragging && <div className="gt-lib-drop-mask">松开添加到此目标</div>}

      {history ? (
        <div className="gt-lib-section">
          <div className="gt-lib-bar">
            <button className="gt-lib-chip" disabled={busy} onClick={() => { setHistory(undefined); setMessage(''); setIsError(false); }} data-tool="command">
              <ArrowLeft size={13} />返回资料
            </button>
            <span className="gt-lib-title" title={history.item.name}>{history.item.name}</span>
          </div>
          <div className="gt-lib-list">
            {history.versions.map(v => (
              <div key={v.revision} className="gt-lib-ver">
                <div className="gt-lib-ver-info">
                  <span>{v.message}</span>
                  <small>{v.actor} · {new Date(v.time).toLocaleString()}</small>
                </div>
                <div className="gt-lib-row-ops">
                  <button className="gt-lib-chip" disabled={busy} onClick={() => run('diff', history.item, v.revision)} data-tool="command">对比</button>
                  <button className="gt-lib-chip is-accent" disabled={busy} onClick={() => run('restore', history.item, v.revision)} data-tool="command">恢复此版</button>
                </div>
              </div>
            ))}
          </div>
          {history.next && (
            <button className="gt-lib-chip" disabled={busy} onClick={() => run('history', history.item)} data-tool="command">更早版本</button>
          )}
        </div>
      ) : (
        <>
          {folder ? (
            <div className="gt-lib-bar">
              <button
                className="gt-lib-chip"
                disabled={busy}
                onClick={() => { setPage(0); setPath(path.slice(0, -1)); setQuery(''); setShowRemoved(false); }} data-tool="command"
              >
                <ArrowLeft size={13} />返回上级
              </button>
              <span className="gt-lib-title" title={path.at(-1)?.name}>{path.at(-1)?.name}</span>
            </div>
          ) : (
            <>
              <div className="gt-lib-bar">
                <button className="gt-lib-chip is-accent" aria-label="添加文件" disabled={busy} onClick={() => run('pickFile')} data-tool="command">
                  <FilePlus2 size={13} />文件
                </button>
                <button className="gt-lib-chip" aria-label="关联文件夹" disabled={busy} onClick={() => run('pickFolder')} data-tool="command">
                  <FolderPlus size={13} />文件夹
                </button>
                <button
                  className={'gt-lib-chip' + (showUrl ? ' is-accent' : '')}
                  aria-label="添加网页链接"
                  aria-expanded={showUrl}
                  disabled={busy}
                  onClick={() => setShowUrl(v => !v)} data-tool="command"
                >
                  <Link2 size={13} />链接
                </button>
              </div>
              {showUrl && (
                <div className="gt-lib-url">
                  <input
                    ref={urlInputRef}
                    aria-label="网页链接"
                    placeholder="https://..."
                    disabled={busy}
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && url.trim() && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void run('url');
                      }
                    }} data-tool="settings"
                  />
                  <button className="gt-lib-chip is-accent" disabled={busy || !url.trim()} onClick={() => run('url')} data-tool="command">
                    添加链接
                  </button>
                </div>
              )}
            </>
          )}

          {showSearch && (
            <div className="gt-lib-search">
              <Search size={13} />
              <input
                aria-label="搜索资料"
                placeholder="筛选附件…"
                disabled={busy}
                value={query}
                onChange={e => setQuery(e.target.value)} data-tool="search"
              />
            </div>
          )}

          {progress && <div className="gt-lib-progress" role="status">{progress}</div>}

          {visible.length === 0 ? (
            <div className="gt-lib-empty">
              {showRemoved
                ? '没有已移除的附件'
                : trimmedQuery
                  ? '没有匹配的附件'
                  : '拖入文件、粘贴截图，或点上方添加'}
            </div>
          ) : (
            <div className="gt-lib-list">
              {visible.map(i => (
                <div key={i.id} className="gt-lib-row" data-removed={i.removed || undefined}>
                  <button
                    className="gt-lib-open"
                    disabled={busy || i.removed}
                    title={i.removed || i.kind === 'folder' || i.kind === 'url' ? i.name : '预览 ' + i.name}
                    onClick={() => {
                      if (i.kind === 'folder') {
                        setPage(0);
                        setPath([...path, i]);
                        setQuery('');
                        setShowRemoved(false);
                      } else if (i.kind === 'url') {
                        void run('open', i);
                      } else {
                        setPreview(i);
                      }
                    }} data-tool="command"
                  >
                    <span className="gt-lib-kind" data-kind={i.kind}><KindIcon kind={i.kind} /></span>
                    <span className="gt-lib-name">{i.name}</span>
                    {i.kind === 'folder' && !i.removed && <ChevronRight size={13} className="gt-lib-chev" />}
                  </button>
                  <div className="gt-lib-row-ops">
                    {i.removed ? (
                      <button className="gt-lib-chip is-accent" disabled={busy} onClick={() => run('restore', i)} data-tool="command">
                        <RotateCcw size={12} />恢复关联
                      </button>
                    ) : (
                      <>
                        {(i.kind === 'file' || i.kind === 'screenshot') && (
                          <button className="gt-lib-chip" disabled={busy} onClick={() => run('open', i)} data-tool="command">
                            打开
                          </button>
                        )}
                        {i.working && (
                          <button className="gt-lib-chip is-save" disabled={busy} onClick={() => run('save', i)} data-tool="command">
                            <Save size={12} />回存副本
                          </button>
                        )}
                        {['file', 'screenshot'].includes(i.kind) && (
                          <button
                            className="gt-lib-icon-btn"
                            title="编辑副本"
                            aria-label="编辑副本"
                            disabled={busy}
                            onClick={() => run('edit', i)} data-tool="command"
                          >
                            <Pencil size={13} />
                          </button>
                        )}
                      </>
                    )}
                    {i.revision && i.kind !== 'folder' && (
                      <button
                        className="gt-lib-icon-btn"
                        title="历史版本"
                        aria-label="历史版本"
                        disabled={busy}
                        onClick={() => run('history', i)} data-tool="command"
                      >
                        <History size={13} />
                      </button>
                    )}
                    {!i.removed && !folder && (
                      <button
                        className="gt-lib-icon-btn is-danger"
                        title="移除"
                        aria-label="移除"
                        disabled={busy}
                        onClick={() => run('remove', i)} data-tool="command"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {(page > 0 || hasNext || removedItems.length > 0 || showRemoved) && (
            <div className="gt-lib-subbar">
              {(removedItems.length > 0 || showRemoved) && (
                <button
                  className="gt-lib-link"
                  disabled={busy}
                  onClick={() => setShowRemoved(v => !v)} data-tool="command"
                >
                  {showRemoved ? '返回附件' : `已移除 (${removedItems.length})`}
                </button>
              )}
              {(page > 0 || hasNext) && (
                <div className="gt-lib-pager">
                  {page > 0 && <button className="gt-lib-link" disabled={busy} onClick={() => setPage(page - 100)} data-tool="command">上一页</button>}
                  {hasNext && <button className="gt-lib-link" disabled={busy} onClick={() => setPage(page + 100)} data-tool="command">下一页</button>}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {message && (
        <pre role="status" className={'gt-lib-status' + (isError ? ' is-error' : '')}>
          {message}
        </pre>
      )}

      {!history && !folder && (
        <div className="gt-lib-foot">
          {simulated && <span>刷新后清空，仅保留当前会话的副本</span>}
          <span>
            副本历史存于本机
            {peers?.length ? ` · 伴侣可读：${peers.join('、')}` : ''}
          </span>
        </div>
      )}
    </div>
  );
}
