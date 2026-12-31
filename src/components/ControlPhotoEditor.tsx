import { useEffect, useRef, useState } from 'react';
import { ImagePlus, RotateCcw, Trash2 } from 'lucide-react';
import { prepareStudioImageFile } from '../engine/styleStudio';
import { photoLimit, photoScale, photoStyle, validPhoto, type ControlPhoto } from '../engine/controlPhoto';

const clamp = (v: number) => Math.max(0, Math.min(100, v));
export function ControlPhotoEditor({ photo, frame, radius, change, loading }: {
  photo?: ControlPhoto; frame: number; radius: string;
  change: (next?: ControlPhoto) => void; loading: (busy: boolean) => void;
}) {
  const [error, report] = useState('');
  const upload = useRef<AbortController | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const drag = useRef<{ x: number; y: number; start: ControlPhoto } | undefined>(undefined);
  useEffect(() => () => { upload.current?.abort(); loading(false); }, [loading]);
  async function choose(file: File) {
    upload.current?.abort();
    const task = upload.current = new AbortController();
    report(''); loading(true);
    try {
      const image = await prepareStudioImageFile(file, task.signal, { dimension: 960, length: photoLimit });
      if (task.signal.aborted) return;
      const next = { src: image.dataUrl, ratio: image.width / image.height, frame, zoom: 1, x: 50, y: 50 };
      if (!validPhoto(next)) throw Error('图片比例不适合这个控件，请换一张图片。');
      change(next);
    } catch (e) {
      if (!task.signal.aborted) report(e instanceof Error ? e.message : '图片读取失败，请重试。');
    } finally {
      if (!task.signal.aborted) { upload.current = undefined; loading(false); }
    }
  }
  const active = photo && { ...photo, frame };
  return <div className="control-photo">
    <input data-tool="protected" ref={input} type="file" hidden aria-label="上传控件背景" accept="image/png,image/jpeg,image/webp"
      onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void choose(file); }}/>
    <div className="photo-stage" onDragOver={e => e.preventDefault()} onDrop={e => {
      e.preventDefault(); const file = e.dataTransfer.files[0]; if (file) void choose(file);
    }}>
      <div className="photo-mask" data-tool="protected" tabIndex={0} role="button" aria-label={active ? '拖动图片或按方向键调整取景' : '选择背景图片'}
        style={{ width: 'min(100%, ' + 168 * frame + 'px)', aspectRatio: frame, borderRadius: radius,
          ...(active && photoStyle(active)) }}
        onClick={() => { if (!active) input.current?.click(); }}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); return; }
          if (!active || !e.key.startsWith('Arrow')) return;
          e.preventDefault();
          change({ ...active, x: clamp(active.x + (e.key === 'ArrowLeft' ? 2 : e.key === 'ArrowRight' ? -2 : 0)),
            y: clamp(active.y + (e.key === 'ArrowUp' ? 2 : e.key === 'ArrowDown' ? -2 : 0)) });
        }}
        onPointerDown={e => {
          if (!active) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, start: active };
        }}
        onLostPointerCapture={() => { drag.current = undefined; }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const scale = photoScale(d.start);
          const r = e.currentTarget.getBoundingClientRect();
          change({ ...d.start,
            x: scale.width > 1 ? clamp(d.start.x - (e.clientX - d.x) * 100 / (r.width * (scale.width - 1))) : 50,
            y: scale.height > 1 ? clamp(d.start.y - (e.clientY - d.y) * 100 / (r.height * (scale.height - 1))) : 50 });
        }}>{!active && <ImagePlus size={24}/>}</div>
    </div>
    <small>{active ? '拖动图片调整取景，放大后可上下左右移动。' : '按控件形状裁剪。可拖入 PNG、JPG 或 WebP，最大 8 MB。'}</small>
    {active && <label>缩放 · {Math.round(active.zoom * 100)}%
      <input data-tool="settings" type="range" aria-label="图片缩放" min="1" max="6" step="0.01" value={active.zoom}
        onChange={e => change({ ...active, zoom: Number(e.target.value) })}/>
    </label>}
    <div className="photo-actions">
      <button data-tool="command" onClick={() => input.current?.click()}><ImagePlus size={15}/>{active ? '换图' : '选择本地图片'}</button>
      {active && <>
        <button data-tool="command" onClick={() => change({ ...active, x: 50, y: 50, zoom: 1 })}><RotateCcw size={14}/>复位</button>
        <button data-tool="command" onClick={() => { upload.current?.abort(); loading(false); change(); report(''); }}><Trash2 size={14}/>移除</button>
      </>}
    </div>
    {error && <small role="alert">{error}</small>}
  </div>;
}
