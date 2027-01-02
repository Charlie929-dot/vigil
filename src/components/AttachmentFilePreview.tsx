import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { AttachmentAPI } from '../goalAttachments';
import { ATTACHMENT_INDEX_LIMIT } from '../goalAttachments';
import { ATTACHMENT_MAX_BYTES, isImageFile, useLibrary } from './GoalAttachments';
import type { InlineItem } from './InlineAttachmentEditor';

export async function readSavedFile(
  read: AttachmentAPI['goalAttachments'],
  goalId: string,
  id: string,
  signal: AbortSignal,
  scope?: { nodeId?: string; progressId?: string },
) {
  let offset = 0;
  const scopeFields = {
    ...(scope?.nodeId ? { nodeId: scope.nodeId } : {}),
    ...(scope?.progressId ? { progressId: scope.progressId } : {}),
  };
  while (offset < ATTACHMENT_INDEX_LIMIT) {
    signal.throwIfAborted();
    const page = await read({ action: 'list', goalId, ...scopeFields, offset });
    signal.throwIfAborted();
    const item = page.items?.find(i => i.id === id && !i.removed);
    if (item) {
      if (item.kind === 'url') return new File([item.url ?? item.name], item.name, { type: 'text/plain' });
      if (item.kind === 'folder') throw new Error('请在目标附件库中浏览文件夹。');
      const chunks: BlobPart[] = [];
      let pos = 0;
      while (chunks.length < 1024) {
        const part = await read({ action: 'read', goalId, ...scopeFields, attachmentId: id, revision: item.revision, offset: pos });
        signal.throwIfAborted();
        if (part.revision !== item.revision || part.data === undefined) break;
        const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
        pos += bytes.length;
        if (part.offset !== pos || pos > ATTACHMENT_MAX_BYTES) break;
        chunks.push(bytes);
        if (part.eof) return new File(chunks, item.name, { type: item.kind === 'screenshot' ? 'image/png' : '' });
        if (!bytes.length) break;
      }
      throw new Error('文件不完整或已更新，请重新预览。');
    }
    if (page.eof || !page.offset || page.offset <= offset) break;
    offset = page.offset;
  }
  throw new Error('附件不存在或已移除。');
}

// Adapted from T3 Code packages/shared/src/filePreview.ts (MIT, see composer/LICENSE.txt).
export function filePreviewKind(file: File) {
  const mime = file.type.split(';')[0].trim().toLowerCase();
  const name = file.name.toLowerCase();
  const extension = name.slice(name.lastIndexOf('.'));
  const generic = !mime || mime === 'application/octet-stream' || mime === 'text/plain';
  if (/^\.(docx|pptx|xlsx|odt|ods|odp|zip|jar)$/.test(extension)) return 'archive';
  if (mime === 'application/pdf' || (generic && extension === '.pdf')) return 'pdf';
  if (isImageFile(file) || (generic && extension === '.svg')) return 'image';
  if (/^\.(m3u8?|pls|asx)$/.test(extension)) return 'text';
  if (mime.startsWith('video/') || (generic && /^\.(mp4|webm|mov|mkv)$/.test(extension))) return 'video';
  if (mime.startsWith('audio/') || (generic && /^\.(mp3|wav|ogg|m4a|flac)$/.test(extension))) return 'audio';
  return 'text';
}

function PdfPages({ file, fail }: { file: File; fail: () => void }) {
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void Promise.all([import('./composer/pdfDocument'), file.arrayBuffer()]).then(async ([pdf, bytes]) => {
      if (!active) return;
      const task = pdf.openPdf(bytes);
      dispose = () => { void task.destroy(); };
      const result = await task.promise;
      if (active) setDoc(result);
    }).catch(() => { if (active) fail(); });
    return () => { active = false; dispose?.(); };
  }, [file, fail]);
  useEffect(() => {
    if (!doc) return;
    let active = true;
    let cancel: (() => void) | undefined;
    void doc.getPage(page).then(async p => {
      if (!active) return;
      const el = canvas.current!;
      const base = p.getViewport({ scale: 1 });
      const viewport = p.getViewport({ scale: Math.min(2, 2400 / Math.max(base.width, base.height)) });
      el.width = viewport.width;
      el.height = viewport.height;
      const task = p.render({ canvas: el, viewport });
      cancel = () => task.cancel();
      await task.promise;
    }).catch(() => { if (active) fail(); });
    return () => { active = false; cancel?.(); };
  }, [doc, page, fail]);
  return <>
    {doc ? <div className="iae-pages">
      <button type="button" data-tool="command" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
      {page} / {doc.numPages}
      <button type="button" data-tool="command" aria-label="下一页" disabled={page >= doc.numPages} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
    </div> : '正在打开 PDF…'}
    <canvas ref={canvas} />
  </>;
}

export function AttachmentFilePreview({ item, goalId, nodeId, progressId, close, siblings = [], select }: {
  item: InlineItem; goalId?: string; nodeId?: string; progressId?: string; close: () => void;
  siblings?: InlineItem[]; select?: (item: InlineItem) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const api = useLibrary();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [copy, setCopy] = useState('复制文本');
  const [result, setResult] = useState<{ file: File; url: string; text?: string; truncated?: boolean }>();
  const [fail] = useState(() => () => setError('无法解码此文件，请检查格式或文件是否完整。'));
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let url = '';
    setResult(undefined);
    setError('');
    async function load() {
      const file = 'source' in item ? item.file : goalId && api?.goalAttachments
        ? await readSavedFile(api.goalAttachments, goalId, item.id, signal, { nodeId, progressId }) : undefined;
      signal.throwIfAborted();
      if (!file) throw new Error('无法读取原文件，请重新粘贴或选择文件。');
      if (filePreviewKind(file) === 'archive') {
        const { archivePreview } = await import('./composer/officeArchive');
        signal.throwIfAborted();
        const text = await archivePreview(file, signal);
        signal.throwIfAborted();
        setResult({ file, url, text });
      } else if (filePreviewKind(file) === 'text') {
        const limit = 256 * 1024;
        const bytes = new Uint8Array(await file.slice(0, limit).arrayBuffer());
        signal.throwIfAborted();
        const truncated = file.size > limit;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
          if (text.includes('\0')) throw new TypeError();
          setResult({ file, url, text, truncated });
        } catch {
          const rows = ['二进制文件 · ' + file.size + ' 字节'];
          for (let i = 0; i < Math.min(512, bytes.length); i += 16) {
            rows.push(Array.from(bytes.slice(i, i + 16), b => b.toString(16).padStart(2, '0')).join(' '));
          }
          setResult({ file, url, text: rows.join('\n'), truncated: file.size > 512 });
        }
      } else {
        url = URL.createObjectURL(file);
        setResult({ file, url });
      }
    }
    void load().catch(err => {
      if (!signal.aborted) setError(err instanceof TypeError ? '暂不支持此文件的内容预览。' : err.message);
    });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [item, goalId, api, attempt]);
  const kind = result && filePreviewKind(result.file);
  const index = siblings.findIndex(entry => entry.id === item.id);
  const move = (delta: number) => {
    if (index >= 0 && siblings[index + delta]) select?.(siblings[index + delta]);
  };
  return (
    <dialog ref={ref} data-tool="readonly" className="iae-preview" aria-label={item.name}
      onCancel={close} onKeyDown={e => {
        e.stopPropagation();
        if (e.target instanceof HTMLMediaElement || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.key === 'ArrowLeft') move(-1);
        if (e.key === 'ArrowRight') move(1);
      }} onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <header>
        <span title={item.name}>{item.name}</span>
        {index >= 0 && siblings.length > 1 && <>
          <button type="button" data-tool="command" aria-label="上一个附件" disabled={index === 0} onClick={() => move(-1)}><ChevronLeft size={16} /></button>
          <button type="button" data-tool="command" aria-label="下一个附件" disabled={index === siblings.length - 1} onClick={() => move(1)}><ChevronRight size={16} /></button>
        </>}
        {kind === 'image' && <>
          <button type="button" data-tool="command" aria-label="缩小" disabled={zoom <= 1} onClick={() => setZoom(zoom - 0.5)}><ZoomOut size={16} /></button>
          <button type="button" data-tool="command" aria-label="放大" disabled={zoom >= 4} onClick={() => setZoom(zoom + 0.5)}><ZoomIn size={16} /></button>
        </>}
        {result?.text !== undefined && <button type="button" data-tool="command" title={copy} aria-label={copy}
          onClick={() => void navigator.clipboard.writeText(result.text!).then(() => setCopy('已复制'), () => setCopy('复制失败'))}>
          <Copy size={16} />
        </button>}
        <button type="button" data-tool="command" aria-label="关闭预览" onClick={close}><X size={16} /></button>
      </header>
      <div className="iae-viewer">
        {error ? <div role="alert">{error} <button type="button" data-tool="command" onClick={() => retry(attempt + 1)}>重试</button></div>
          : !result ? '正在读取附件…'
          : kind === 'image' ? <img src={result.url} alt={item.name} onError={fail} style={{ zoom }} />
          : kind === 'video' ? <video controls src={result.url} onError={fail} />
          : kind === 'audio' ? <audio controls src={result.url} onError={fail} />
          : kind === 'pdf' ? <PdfPages file={result.file} fail={fail} />
          : <><pre>{result.text || '空文件'}</pre>{result.truncated && '仅显示文件开头的部分内容'}</>}
      </div>
    </dialog>
  );
}
