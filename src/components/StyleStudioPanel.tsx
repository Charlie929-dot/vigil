import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Image as ImageIcon, Move, Palette, RotateCcw, Sparkles, Trash2, Upload } from 'lucide-react';
import {
  BACKGROUND_FITS,
  DEFAULT_STYLE_BACKGROUND,
  DEFAULT_STYLE_STUDIO,
  STYLE_PRESET_SWATCHES,
  STYLE_SAMPLE_BACKGROUNDS,
  STYLE_STUDIO_LIMITS,
  SURFACE_TINT_SWATCHES,
  buildBackgroundStyle,
  clampInt,
  evaluateReadability,
  isIsolatedStyleStudioEnv,
  isStyleStudioCustomized,
  normalizeHexColor,
  pickReadableInk,
  prepareStudioImageFile,
  type BackgroundFit,
  type SampleBackgroundId,
  type StyleStudioConfig,
} from '../engine/styleStudio';
import './styleStudioPanel.css';

type StudioTool = 'palette' | 'layout' | 'background' | 'glass';

const TOOL_TABS: ReadonlyArray<{ id: StudioTool; label: string; icon: typeof Palette }> = [
  { id: 'palette', label: '调色盘', icon: Palette },
  { id: 'layout', label: '大小与位置', icon: Move },
  { id: 'background', label: '图片背景', icon: ImageIcon },
  { id: 'glass', label: '虚化与毛玻璃', icon: Sparkles },
];

const ANCHOR_POINTS: ReadonlyArray<{ label: string; symbol: string; x: number; y: number }> = [
  { label: '左上', symbol: '↖', x: -80, y: -56 },
  { label: '正上', symbol: '↑', x: 0, y: -56 },
  { label: '右上', symbol: '↗', x: 80, y: -56 },
  { label: '偏左', symbol: '←', x: -80, y: 0 },
  { label: '居中', symbol: '•', x: 0, y: 0 },
  { label: '偏右', symbol: '→', x: 80, y: 0 },
  { label: '左下', symbol: '↙', x: -80, y: 56 },
  { label: '正下', symbol: '↓', x: 0, y: 56 },
  { label: '右下', symbol: '↘', x: 80, y: 56 },
];

interface StyleStudioPanelProps {
  config: StyleStudioConfig;
  theme: 'day' | 'night';
  onChange: (next: StyleStudioConfig) => void;
  onReset: () => void;
}

export function StyleStudioPanel({ config, theme, onChange, onReset }: StyleStudioPanelProps) {
  const [tool, setTool] = useState<StudioTool>('palette');
  const [hexDraft, setHexDraft] = useState(config.accentColor ?? '');
  const [tintDraft, setTintDraft] = useState(config.surfaceTint ?? '');
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const fileInputId = useId();
  const isolated = isIsolatedStyleStudioEnv();

  useEffect(() => {
    setHexDraft(config.accentColor ?? '');
  }, [config.accentColor]);

  useEffect(() => {
    setTintDraft(config.surfaceTint ?? '');
  }, [config.surfaceTint]);

  useEffect(() => () => {
    uploadAbortRef.current?.abort();
  }, []);

  const customized = isStyleStudioCustomized(config);
  const readability = evaluateReadability(config, theme);
  const bgStyle = buildBackgroundStyle(config, theme);
  const activeAccent = config.accentColor ?? '#306c5d';
  const activeAccentInk = pickReadableInk(activeAccent);

  function patch(partial: Partial<StyleStudioConfig>) {
    setError('');
    setStatus('');
    onChange({ ...config, ...partial });
  }

  function patchBackground(partial: Partial<StyleStudioConfig['background']>) {
    setError('');
    setStatus('');
    onChange({
      ...config,
      background: { ...config.background, ...partial },
    });
  }

  function updateCanvasFromClientPoint(clientX: number, clientY: number) {
    const el = canvasRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const ratioX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ratioY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));

    if (tool === 'background' && config.background.kind !== 'none') {
      patchBackground({
        positionX: clampInt(ratioX * 100, STYLE_STUDIO_LIMITS.bgPositionX.min, STYLE_STUDIO_LIMITS.bgPositionX.max, 50),
        positionY: clampInt(ratioY * 100, STYLE_STUDIO_LIMITS.bgPositionY.min, STYLE_STUDIO_LIMITS.bgPositionY.max, 50),
      });
    } else {
      const nextX = STYLE_STUDIO_LIMITS.offsetX.min + ratioX * (STYLE_STUDIO_LIMITS.offsetX.max - STYLE_STUDIO_LIMITS.offsetX.min);
      const nextY = STYLE_STUDIO_LIMITS.offsetY.min + ratioY * (STYLE_STUDIO_LIMITS.offsetY.max - STYLE_STUDIO_LIMITS.offsetY.min);
      patch({
        offsetX: clampInt(nextX, STYLE_STUDIO_LIMITS.offsetX.min, STYLE_STUDIO_LIMITS.offsetX.max, 0),
        offsetY: clampInt(nextY, STYLE_STUDIO_LIMITS.offsetY.min, STYLE_STUDIO_LIMITS.offsetY.max, 0),
      });
    }
  }

  function handleCanvasPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    updateCanvasFromClientPoint(event.clientX, event.clientY);
  }

  function handleCanvasPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    updateCanvasFromClientPoint(event.clientX, event.clientY);
  }

  function handleCanvasPointerUp(event: PointerEvent<HTMLDivElement>) {
    if (!dragging) return;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function handleCanvasKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 10 : 4;
    const isBgMode = tool === 'background' && config.background.kind !== 'none';
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Home') {
      if (isBgMode) patchBackground({ positionX: 50, positionY: 50 });
      else patch({ offsetX: 0, offsetY: 0 });
      return;
    }
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (isBgMode) {
      patchBackground({
        positionX: clampInt(config.background.positionX + dx, 0, 100, 50),
        positionY: clampInt(config.background.positionY + dy, 0, 100, 50),
      });
    } else {
      patch({
        offsetX: clampInt(config.offsetX + dx, STYLE_STUDIO_LIMITS.offsetX.min, STYLE_STUDIO_LIMITS.offsetX.max, 0),
        offsetY: clampInt(config.offsetY + dy, STYLE_STUDIO_LIMITS.offsetY.min, STYLE_STUDIO_LIMITS.offsetY.max, 0),
      });
    }
  }

  async function handleImageUpload(file: File) {
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploading(true);
    setError('');
    setStatus('');
    try {
      const prepared = await prepareStudioImageFile(file, controller.signal);
      if (controller.signal.aborted) return;
      onChange({
        ...config,
        background: {
          ...config.background,
          kind: 'image',
          sampleId: null,
          dataUrl: prepared.dataUrl,
          name: prepared.name,
        },
      });
      setStatus(`已载入背景图「${prepared.name}」（${prepared.width}×${prepared.height}）`);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : '图片载入失败，请换一张再试。');
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
        setUploading(false);
      }
    }
  }

  function applySample(sampleId: SampleBackgroundId) {
    const sample = STYLE_SAMPLE_BACKGROUNDS.find((item) => item.id === sampleId);
    if (!sample) return;
    setError('');
    onChange({
      ...config,
      background: {
        ...config.background,
        kind: 'sample',
        sampleId: sample.id,
        dataUrl: null,
        name: sample.label,
      },
    });
    setStatus(`已应用示例背景「${sample.label}」`);
  }

  function clearBackground() {
    setError('');
    onChange({
      ...config,
      background: { ...DEFAULT_STYLE_BACKGROUND },
    });
    setStatus('已清除背景图片');
  }

  const isBgDragMode = tool === 'background' && config.background.kind !== 'none';
  const pinLeftPct = isBgDragMode
    ? config.background.positionX
    : ((config.offsetX - STYLE_STUDIO_LIMITS.offsetX.min) / (STYLE_STUDIO_LIMITS.offsetX.max - STYLE_STUDIO_LIMITS.offsetX.min)) * 100;
  const pinTopPct = isBgDragMode
    ? config.background.positionY
    : ((config.offsetY - STYLE_STUDIO_LIMITS.offsetY.min) / (STYLE_STUDIO_LIMITS.offsetY.max - STYLE_STUDIO_LIMITS.offsetY.min)) * 100;

  return (
    <section className="style-studio" aria-label="画图风格样式工作台" data-tour="settings-style-studio">
      <div className="style-studio-head">
        <div className="style-studio-title">
          <strong>样式工作台</strong>
          {isolated && <span className="style-studio-badge">网页预览 · 独立隔离</span>}
        </div>
        <button
          type="button"
          className="style-studio-reset"
          disabled={!customized}
          onClick={() => {
            setError('');
            setStatus('已恢复样式工作台默认设置');
            onReset();
          }}
          data-tool="command"
        >
          <RotateCcw size={12} />
          恢复工作台默认
        </button>
      </div>

      {/* Live interactive paint-tool canvas */}
      <div
        ref={canvasRef}
        className={`style-canvas${dragging ? ' is-dragging' : ''}`}
        role="slider"
        tabIndex={0}
        aria-label={isBgDragMode ? '拖拽调整背景焦点位置' : '拖拽调整悬浮球与画布位置'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pinLeftPct)}
        aria-valuetext={
          isBgDragMode
            ? `背景焦点 X ${config.background.positionX}%，Y ${config.background.positionY}%`
            : `画布偏移 X ${config.offsetX}px，Y ${config.offsetY}px`
        }
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        onPointerCancel={handleCanvasPointerUp}
        onKeyDown={handleCanvasKeyDown}
        data-tool="settings"
      >
        <div
          className="style-canvas-bg"
          style={{
            backgroundImage: bgStyle.active ? bgStyle.backgroundImage : undefined,
            backgroundSize: bgStyle.active ? bgStyle.backgroundSize : undefined,
            backgroundRepeat: bgStyle.active ? bgStyle.backgroundRepeat : undefined,
            backgroundPosition: bgStyle.active ? bgStyle.backgroundPosition : undefined,
            filter: config.bgBlur > 0 ? `blur(${Math.round(config.bgBlur * 0.55)}px)` : undefined,
          }}
        />
        {bgStyle.active && (
          <div
            className="style-canvas-scrim"
            style={{
              opacity: config.scrimOpacity / 100,
              backgroundColor: theme === 'night' ? '#0c1614' : '#f8f6ef',
            }}
          />
        )}
        <div
          className="style-canvas-card"
          style={{
            backgroundColor: config.surfaceTint
              ? `color-mix(in srgb, ${config.surfaceTint} ${config.surfaceOpacity}%, transparent)`
              : `color-mix(in srgb, var(--surface) ${config.surfaceOpacity}%, transparent)`,
            backdropFilter: config.glassBlur > 0 ? `blur(${config.glassBlur}px)` : undefined,
            transform: `translate(${Math.round(config.offsetX * 0.16)}px, ${Math.round(config.offsetY * 0.16)}px) scale(${(config.uiScale / 100).toFixed(2)})`,
          }}
        >
          <span
            className="style-canvas-orb"
            style={{
              width: `${Math.round(22 * (config.orbScale / 100))}px`,
              height: `${Math.round(22 * (config.orbScale / 100))}px`,
              borderColor: config.accentColor ?? 'var(--accent)',
            }}
          />
          <div className="style-canvas-meta">
            <span>专注卡片预览</span>
            <small>{config.background.kind === 'none' ? '纯色画布' : config.background.name}</small>
          </div>
          <span
            className="style-canvas-cta"
            style={{
              backgroundColor: config.accentColor ?? 'var(--accent)',
              color: config.accentColor ? activeAccentInk : 'var(--accent-ink)',
            }}
          >
            按钮
          </span>
        </div>
        <span
          className="style-canvas-pin"
          style={{ left: `${pinLeftPct}%`, top: `${pinTopPct}%` }}
          aria-hidden="true"
        />
        <span className="style-canvas-coords" aria-hidden="true">
          {isBgDragMode
            ? `焦点 ${config.background.positionX}% · ${config.background.positionY}%`
            : `偏移 ${config.offsetX}px, ${config.offsetY}px · 缩放 ${config.uiScale}%`}
        </span>
      </div>

      {/* Paint-tool mode bar */}
      <div className="style-tool-bar" role="tablist" aria-label="样式工具切换">
        {TOOL_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tool === id}
            aria-pressed={tool === id}
            className={`style-tool-tab${tool === id ? ' active' : ''}`}
            onClick={() => setTool(id)}
            data-tool="command"
          >
            <Icon size={13} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Tool 1: Palette */}
      {tool === 'palette' && (
        <div className="style-tool-pane" role="tabpanel" aria-label="调色盘">
          <div className="style-field-head">
            <span>强调色板</span>
            <button
              type="button"
              className="style-mini-btn"
              disabled={!config.accentColor}
              onClick={() => patch({ accentColor: null })}
              data-tool="command"
            >
              跟随主题
            </button>
          </div>
          <div className="style-swatch-grid" role="group" aria-label="预设强调色">
            {STYLE_PRESET_SWATCHES.map((swatch) => {
              const selected = config.accentColor === swatch.hex;
              return (
                <button
                  key={swatch.id}
                  type="button"
                  className="style-swatch"
                  aria-label={`${swatch.label} ${swatch.hex}`}
                  aria-pressed={selected}
                  title={`${swatch.label} (${swatch.hex})`}
                  style={{ '--swatch': swatch.hex } as React.CSSProperties}
                  onClick={() => patch({ accentColor: swatch.hex })}
                  data-tool="command"
                />
              );
            })}
          </div>
          <div className="style-color-row">
            <label className="style-color-picker">
              <span>自定义强调色</span>
              <input
                type="color"
                aria-label="选择自定义强调色"
                value={config.accentColor ?? '#306c5d'}
                onChange={(e) => patch({ accentColor: normalizeHexColor(e.target.value) })}
                data-tool="settings"
              />
            </label>
            <input
              type="text"
              className="style-hex-input"
              aria-label="强调色十六进制值"
              placeholder="#306c5d"
              maxLength={7}
              value={hexDraft}
              onChange={(e) => {
                const next = e.target.value;
                setHexDraft(next);
                const parsed = normalizeHexColor(next);
                if (parsed) patch({ accentColor: parsed });
              }}
              onBlur={() => {
                if (!hexDraft.trim()) patch({ accentColor: null });
                else if (!normalizeHexColor(hexDraft)) setHexDraft(config.accentColor ?? '');
              }}
              data-tool="settings"
            />
          </div>

          <div className="style-field-head">
            <span>面板底色微调</span>
            <button
              type="button"
              className="style-mini-btn"
              disabled={!config.surfaceTint}
              onClick={() => patch({ surfaceTint: null })}
              data-tool="command"
            >
              跟随主题
            </button>
          </div>
          <div className="style-tint-row">
            <div className="style-swatch-row" role="group" aria-label="预设面板底色">
              {SURFACE_TINT_SWATCHES.map((swatch) => (
                <button
                  key={swatch.id}
                  type="button"
                  className="style-swatch"
                  aria-label={`${swatch.label} ${swatch.hex}`}
                  aria-pressed={config.surfaceTint === swatch.hex}
                  title={`${swatch.label} (${swatch.hex})`}
                  style={{ '--swatch': swatch.hex } as React.CSSProperties}
                  onClick={() => patch({ surfaceTint: swatch.hex })}
                  data-tool="command"
                />
              ))}
            </div>
            <input
              type="color"
              aria-label="选择自定义面板底色"
              className="style-inline-color"
              value={config.surfaceTint ?? (theme === 'night' ? '#21312e' : '#fffef9')}
              onChange={(e) => patch({ surfaceTint: normalizeHexColor(e.target.value) })}
              data-tool="settings"
            />
            <input
              type="text"
              className="style-hex-input style-hex-compact"
              aria-label="面板底色十六进制值"
              placeholder="默认"
              maxLength={7}
              value={tintDraft}
              onChange={(e) => {
                const next = e.target.value;
                setTintDraft(next);
                const parsed = normalizeHexColor(next);
                if (parsed) patch({ surfaceTint: parsed });
              }}
              onBlur={() => {
                if (!tintDraft.trim()) patch({ surfaceTint: null });
                else if (!normalizeHexColor(tintDraft)) setTintDraft(config.surfaceTint ?? '');
              }}
              data-tool="settings"
            />
          </div>

          <label className="style-slider">
            <div className="style-field-head">
              <span>面板不透明度</span>
              <strong>{config.surfaceOpacity}%</strong>
            </div>
            <input
              type="range"
              aria-label="面板不透明度"
              min={STYLE_STUDIO_LIMITS.surfaceOpacity.min}
              max={STYLE_STUDIO_LIMITS.surfaceOpacity.max}
              value={config.surfaceOpacity}
              onChange={(e) => patch({ surfaceOpacity: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>
        </div>
      )}

      {/* Tool 2: Size & Position */}
      {tool === 'layout' && (
        <div className="style-tool-pane" role="tabpanel" aria-label="大小与位置">
          <label className="style-slider">
            <div className="style-field-head">
              <span>界面密度缩放</span>
              <strong>{config.uiScale}%</strong>
            </div>
            <input
              type="range"
              aria-label="界面密度缩放"
              min={STYLE_STUDIO_LIMITS.uiScale.min}
              max={STYLE_STUDIO_LIMITS.uiScale.max}
              value={config.uiScale}
              onChange={(e) => patch({ uiScale: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <label className="style-slider">
            <div className="style-field-head">
              <span>悬浮球大小</span>
              <strong>{config.orbScale}%</strong>
            </div>
            <input
              type="range"
              aria-label="悬浮球大小"
              min={STYLE_STUDIO_LIMITS.orbScale.min}
              max={STYLE_STUDIO_LIMITS.orbScale.max}
              value={config.orbScale}
              onChange={(e) => patch({ orbScale: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <div className="style-layout-grid">
            <div className="style-anchors" role="group" aria-label="九宫格快捷定位">
              {ANCHOR_POINTS.map((pt) => {
                const active = config.offsetX === pt.x && config.offsetY === pt.y;
                return (
                  <button
                    key={pt.label}
                    type="button"
                    aria-label={`定位到${pt.label}`}
                    aria-pressed={active}
                    onClick={() => patch({ offsetX: pt.x, offsetY: pt.y })}
                    data-tool="command"
                  >
                    {pt.symbol}
                  </button>
                );
              })}
            </div>
            <div className="style-offset-sliders">
              <label className="style-slider">
                <div className="style-field-head">
                  <span>水平偏移 X</span>
                  <strong>{config.offsetX}px</strong>
                </div>
                <input
                  type="range"
                  aria-label="水平偏移"
                  min={STYLE_STUDIO_LIMITS.offsetX.min}
                  max={STYLE_STUDIO_LIMITS.offsetX.max}
                  value={config.offsetX}
                  onChange={(e) => patch({ offsetX: Number(e.target.value) })}
                  data-tool="settings"
                />
              </label>
              <label className="style-slider">
                <div className="style-field-head">
                  <span>垂直偏移 Y</span>
                  <strong>{config.offsetY}px</strong>
                </div>
                <input
                  type="range"
                  aria-label="垂直偏移"
                  min={STYLE_STUDIO_LIMITS.offsetY.min}
                  max={STYLE_STUDIO_LIMITS.offsetY.max}
                  value={config.offsetY}
                  onChange={(e) => patch({ offsetY: Number(e.target.value) })}
                  data-tool="settings"
                />
              </label>
              <button
                type="button"
                className="style-mini-btn"
                disabled={
                  config.offsetX === DEFAULT_STYLE_STUDIO.offsetX &&
                  config.offsetY === DEFAULT_STYLE_STUDIO.offsetY &&
                  config.uiScale === DEFAULT_STYLE_STUDIO.uiScale &&
                  config.orbScale === DEFAULT_STYLE_STUDIO.orbScale
                }
                onClick={() =>
                  patch({
                    uiScale: DEFAULT_STYLE_STUDIO.uiScale,
                    orbScale: DEFAULT_STYLE_STUDIO.orbScale,
                    offsetX: DEFAULT_STYLE_STUDIO.offsetX,
                    offsetY: DEFAULT_STYLE_STUDIO.offsetY,
                  })
                }
                data-tool="command"
              >
                居中并复位大小
              </button>
            </div>
          </div>
          <small>也可直接在上方预览画布拖拽或用方向键微调，窄窗口下自动收敛在可视安全区内。</small>
        </div>
      )}

      {/* Tool 3: Image Background */}
      {tool === 'background' && (
        <div className="style-tool-pane" role="tabpanel" aria-label="图片背景">
          <div className="style-field-head">
            <span>内置示例背景（离线可用）</span>
            <button
              type="button"
              className="style-mini-btn"
              disabled={config.background.kind === 'none'}
              onClick={clearBackground}
              data-tool="command"
            >
              <Trash2 size={12} />
              清除背景图
            </button>
          </div>
          <div className="style-sample-grid" role="group" aria-label="示例背景">
            {STYLE_SAMPLE_BACKGROUNDS.map((sample) => {
              const active = config.background.kind === 'sample' && config.background.sampleId === sample.id;
              return (
                <button
                  key={sample.id}
                  type="button"
                  className="style-sample-card"
                  aria-pressed={active}
                  onClick={() => applySample(sample.id)}
                  data-tool="command"
                >
                  <span className="style-sample-thumb" style={{ background: sample.previewSwatch }} aria-hidden="true" />
                  <span>{sample.label}</span>
                </button>
              );
            })}
          </div>

          <div className="style-upload-row">
            <label htmlFor={fileInputId} className="style-upload-btn">
              <Upload size={13} />
              <span>{uploading ? '正在校验与压缩…' : '选择本地图片'}</span>
              <input
                id={fileInputId}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={uploading}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleImageUpload(file);
                }}
                data-tool="protected"
              />
            </label>
            <small>支持 PNG / JPEG / WebP，单张 ≤ 8 MB，仅本机压缩保存，不上传且自动剥离 EXIF。</small>
          </div>

          <div className="style-field-head">
            <span>填充与适配方式</span>
          </div>
          <div className="style-fit-grid" role="group" aria-label="背景适配方式">
            {BACKGROUND_FITS.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={config.background.fit === item.id}
                title={item.hint}
                onClick={() => patchBackground({ fit: item.id as BackgroundFit })}
                data-tool="command"
              >
                {item.label}
              </button>
            ))}
          </div>

          <label className="style-slider">
            <div className="style-field-head">
              <span>背景缩放</span>
              <strong>{config.background.scale}%</strong>
            </div>
            <input
              type="range"
              aria-label="背景缩放"
              min={STYLE_STUDIO_LIMITS.bgScale.min}
              max={STYLE_STUDIO_LIMITS.bgScale.max}
              value={config.background.scale}
              onChange={(e) => patchBackground({ scale: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <div className="style-dual-sliders">
            <label className="style-slider">
              <div className="style-field-head">
                <span>焦点 X</span>
                <strong>{config.background.positionX}%</strong>
              </div>
              <input
                type="range"
                aria-label="背景焦点水平位置"
                min={STYLE_STUDIO_LIMITS.bgPositionX.min}
                max={STYLE_STUDIO_LIMITS.bgPositionX.max}
                value={config.background.positionX}
                onChange={(e) => patchBackground({ positionX: Number(e.target.value) })}
                data-tool="settings"
              />
            </label>
            <label className="style-slider">
              <div className="style-field-head">
                <span>焦点 Y</span>
                <strong>{config.background.positionY}%</strong>
              </div>
              <input
                type="range"
                aria-label="背景焦点垂直位置"
                min={STYLE_STUDIO_LIMITS.bgPositionY.min}
                max={STYLE_STUDIO_LIMITS.bgPositionY.max}
                value={config.background.positionY}
                onChange={(e) => patchBackground({ positionY: Number(e.target.value) })}
                data-tool="settings"
              />
            </label>
          </div>
        </div>
      )}

      {/* Tool 4: Blur & Frosted Glass */}
      {tool === 'glass' && (
        <div className="style-tool-pane" role="tabpanel" aria-label="虚化与毛玻璃">
          <label className="style-slider">
            <div className="style-field-head">
              <span>毛玻璃模糊强度</span>
              <strong>{config.glassBlur}px</strong>
            </div>
            <input
              type="range"
              aria-label="毛玻璃模糊强度"
              min={STYLE_STUDIO_LIMITS.glassBlur.min}
              max={STYLE_STUDIO_LIMITS.glassBlur.max}
              value={config.glassBlur}
              onChange={(e) => patch({ glassBlur: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <label className="style-slider">
            <div className="style-field-head">
              <span>背景图层虚化</span>
              <strong>{config.bgBlur}px</strong>
            </div>
            <input
              type="range"
              aria-label="背景图层虚化"
              min={STYLE_STUDIO_LIMITS.bgBlur.min}
              max={STYLE_STUDIO_LIMITS.bgBlur.max}
              value={config.bgBlur}
              onChange={(e) => patch({ bgBlur: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <label className="style-slider">
            <div className="style-field-head">
              <span>文字可读性遮罩</span>
              <strong>{config.scrimOpacity}%</strong>
            </div>
            <input
              type="range"
              aria-label="文字可读性遮罩"
              min={STYLE_STUDIO_LIMITS.scrimOpacity.min}
              max={STYLE_STUDIO_LIMITS.scrimOpacity.max}
              value={config.scrimOpacity}
              onChange={(e) => patch({ scrimOpacity: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>

          <label className="style-slider">
            <div className="style-field-head">
              <span>面板不透明度</span>
              <strong>{config.surfaceOpacity}%</strong>
            </div>
            <input
              type="range"
              aria-label="毛玻璃面板不透明度"
              min={STYLE_STUDIO_LIMITS.surfaceOpacity.min}
              max={STYLE_STUDIO_LIMITS.surfaceOpacity.max}
              value={config.surfaceOpacity}
              onChange={(e) => patch({ surfaceOpacity: Number(e.target.value) })}
              data-tool="settings"
            />
          </label>
        </div>
      )}

      {/* Readability & feedback footer */}
      <div className={`style-readability is-${readability.level}`} role="status">
        <span>{readability.message}</span>
      </div>
      {status && <small className="style-status" role="status">{status}</small>}
      {error && <small className="style-error" role="alert">{error}</small>}
    </section>
  );
}
