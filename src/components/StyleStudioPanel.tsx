import { useEffect, useId, useRef, useState } from 'react';
import { Trash2, Upload } from 'lucide-react';
import {
  BACKGROUND_FITS,
  DEFAULT_STYLE_BACKGROUND,
  STYLE_SAMPLE_BACKGROUNDS,
  STYLE_STUDIO_LIMITS as L,
  SURFACE_TINT_SWATCHES,
  evaluateReadability,
  isIsolatedStyleStudioEnv,
  prepareStudioImageFile,
  type StyleStudioConfig,
} from '../engine/styleStudio';
import { ColorPad, DragField, Joystick } from './StyleTools';
import './styleStudioPanel.css';

export type StudioTool = 'color' | 'size' | 'move' | 'photo';

interface StyleStudioToolsProps {
  tool: StudioTool;
  config: StyleStudioConfig;
  theme: 'day' | 'night';
  onChange: (next: StyleStudioConfig) => void;
}

const num = (v: number | null, fallback: number) => v ?? fallback;

/** Window-wide style tools shown in the picker popover when「整体」is selected. */
export function StyleStudioTools({ tool, config, theme, onChange }: StyleStudioToolsProps) {
  const [colorKey, setColorKey] = useState<'accentColor' | 'surfaceTint'>('accentColor');
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const uploadAbortRef = useRef<AbortController | null>(null);
  const fileInputId = useId();
  useEffect(() => () => uploadAbortRef.current?.abort(), []);

  const patch = (partial: Partial<StyleStudioConfig>) => { setError(''); setStatus(''); onChange({ ...config, ...partial }); };
  const patchBackground = (partial: Partial<StyleStudioConfig['background']>) =>
    patch({ background: { ...config.background, ...partial } });
  const readability = evaluateReadability(config, theme);

  async function upload(file: File) {
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploading(true); setError(''); setStatus('');
    try {
      const prepared = await prepareStudioImageFile(file, controller.signal);
      if (controller.signal.aborted) return;
      onChange({ ...config, background: { ...config.background, kind: 'image', sampleId: null, dataUrl: prepared.dataUrl, name: prepared.name } });
      setStatus(`已载入「${prepared.name}」（${prepared.width}×${prepared.height}）`);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '图片载入失败，请换一张再试。');
    } finally {
      if (uploadAbortRef.current === controller) { uploadAbortRef.current = null; setUploading(false); }
    }
  }

  const fallbackTint = theme === 'night' ? '#383442' : '#fffef9';
  return <div className="studio-tools" data-tour="settings-style-studio">
    {isIsolatedStyleStudioEnv() && <small className="studio-tools-badge">网页预览 · 独立隔离保存</small>}

    {tool === 'color' && <>
      <div className="tool-chips" role="radiogroup" aria-label="调色对象" data-tool="command">
        {([['accentColor', '主题色'], ['surfaceTint', '面板底色']] as const).map(([id, name]) =>
          <button key={id} type="button" role="radio" aria-checked={colorKey === id} onClick={() => setColorKey(id)} data-tool="command">
            <i style={{ background: config[id] ?? 'var(' + (id === 'accentColor' ? '--accent' : '--surface') + ')' }} />{name}
          </button>)}
        <button type="button" className="tool-chip-reset" disabled={!config[colorKey]} onClick={() => patch({ [colorKey]: null })} data-tool="command">跟随主题</button>
      </div>
      <ColorPad label={colorKey === 'accentColor' ? '主题色' : '面板底色'}
        value={config[colorKey] ?? (colorKey === 'accentColor' ? '#306c5d' : fallbackTint)}
        onChange={hex => patch({ [colorKey]: hex })} />
      {colorKey === 'surfaceTint' && <div className="color-pad-swatches" role="group" aria-label="常用面板底色">
        {SURFACE_TINT_SWATCHES.map(s => <button key={s.id} type="button" title={s.label} aria-label={s.label + ' ' + s.hex}
          aria-pressed={config.surfaceTint === s.hex} style={{ '--swatch': s.hex } as React.CSSProperties}
          onClick={() => patch({ surfaceTint: s.hex })} data-tool="command" />)}
      </div>}
      <DragField strict label="面板不透明度" unit="%" min={L.surfaceOpacity.min} max={L.surfaceOpacity.max}
        value={config.surfaceOpacity} onChange={v => patch({ surfaceOpacity: num(v, L.surfaceOpacity.default) })} />
    </>}

    {tool === 'size' && <div className="drag-grid">
      <DragField strict label="界面缩放" unit="%" min={L.uiScale.min} max={L.uiScale.max}
        value={config.uiScale} onChange={v => patch({ uiScale: num(v, L.uiScale.default) })} />
      <DragField strict label="悬浮球大小" unit="%" min={L.orbScale.min} max={L.orbScale.max}
        value={config.orbScale} onChange={v => patch({ orbScale: num(v, L.orbScale.default) })} />
    </div>}

    {tool === 'move' && <Joystick label="移动悬浮球位置" x={config.offsetX} y={config.offsetY}
      rangeX={L.offsetX.max} rangeY={L.offsetY.max} onMove={(offsetX, offsetY) => patch({ offsetX, offsetY })}>
      <small>窄窗口下自动收敛在可视范围内。</small>
    </Joystick>}

    {tool === 'photo' && <>
      <div className="studio-samples" role="group" aria-label="示例背景">
        {STYLE_SAMPLE_BACKGROUNDS.map(sample => <button key={sample.id} type="button"
          aria-pressed={config.background.kind === 'sample' && config.background.sampleId === sample.id}
          onClick={() => patchBackground({ kind: 'sample', sampleId: sample.id, dataUrl: null, name: sample.label })} data-tool="command">
          <span style={{ background: sample.previewSwatch }} aria-hidden="true" />{sample.label}
        </button>)}
      </div>
      <div className="studio-upload-row">
        <label htmlFor={fileInputId} className="studio-upload">
          <Upload size={13} />{uploading ? '正在校验与压缩…' : config.background.kind === 'image' ? '换一张图片' : '上传本地图片'}
          <input id={fileInputId} type="file" aria-label="上传窗口背景" accept="image/png,image/jpeg,image/webp" disabled={uploading}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void upload(file); }} data-tool="protected" />
        </label>
        <button type="button" disabled={config.background.kind === 'none'} data-tool="command"
          onClick={() => { patch({ background: { ...DEFAULT_STYLE_BACKGROUND } }); setStatus('已清除背景图片'); }}>
          <Trash2 size={13} />清除
        </button>
      </div>
      <small>PNG / JPEG / WebP，≤ 8 MB，仅在本机压缩保存并剥离 EXIF。</small>
      {config.background.kind !== 'none' && <>
        <div className="tool-chips" role="group" aria-label="背景适配方式">
          {BACKGROUND_FITS.map(item => <button key={item.id} type="button" title={item.hint}
            aria-pressed={config.background.fit === item.id} onClick={() => patchBackground({ fit: item.id })} data-tool="command">{item.label}</button>)}
        </div>
        <Joystick label="移动背景焦点" unit="%" x={config.background.positionX - 50} y={config.background.positionY - 50}
          rangeX={50} rangeY={50} onMove={(x, y) => patchBackground({ positionX: x + 50, positionY: y + 50 })} />
        <div className="drag-grid">
          <DragField strict label="背景缩放" unit="%" min={L.bgScale.min} max={L.bgScale.max}
            value={config.background.scale} onChange={v => patchBackground({ scale: num(v, L.bgScale.default) })} />
          <DragField strict label="背景虚化" min={L.bgBlur.min} max={L.bgBlur.max}
            value={config.bgBlur} onChange={v => patch({ bgBlur: num(v, L.bgBlur.default) })} />
          <DragField strict label="毛玻璃" min={L.glassBlur.min} max={L.glassBlur.max}
            value={config.glassBlur} onChange={v => patch({ glassBlur: num(v, L.glassBlur.default) })} />
          <DragField strict label="文字遮罩" unit="%" min={L.scrimOpacity.min} max={L.scrimOpacity.max}
            value={config.scrimOpacity} onChange={v => patch({ scrimOpacity: num(v, L.scrimOpacity.default) })} />
        </div>
      </>}
    </>}

    {(tool === 'color' || tool === 'photo') &&
      <small className={'studio-readability is-' + readability.level} role="status">{readability.message}</small>}
    {status && <small role="status">{status}</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
