import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { MoveHorizontal, Pipette } from 'lucide-react';
import { STYLE_PRESET_SWATCHES, normalizeHexColor } from '../engine/styleStudio';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

type Hsv = { h: number; s: number; v: number };

export function hexToHsv(hex: string): Hsv {
  const clean = normalizeHexColor(hex) ?? '#000000';
  const [r, g, b] = [1, 3, 5].map(i => parseInt(clean.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: max ? d / max * 100 : 0, v: max * 100 };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    const c = v / 100 * (1 - s / 100 * Math.max(0, Math.min(k, 4 - k, 1)));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return '#' + f(5) + f(3) + f(1);
}

type EyeDropperCtor = new () => { open(): Promise<{ sRGBHex: string }> };

/** Hand-drawn HSV palette: saturation/brightness field, hue strip, hex entry and quick swatches. */
export function ColorPad({ label, value, onChange }: { label: string; value: string; onChange: (hex: string) => void }) {
  const [hsv, setHsv] = useState(() => hexToHsv(value));
  const [hex, setHex] = useState(value);
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setHex(value);
    if (hsvToHex(hsv) !== normalizeHexColor(value)) setHsv(hexToHsv(value));
  }, [value]);
  function commit(next: Hsv) {
    setHsv(next);
    const out = hsvToHex(next);
    setHex(out);
    onChange(out);
  }
  function fromPointer(e: PointerEvent<HTMLDivElement>) {
    const r = field.current!.getBoundingClientRect();
    if (!r.width || !r.height) return;
    commit({ ...hsv, s: Math.round(clamp((e.clientX - r.left) / r.width, 0, 1) * 100), v: Math.round(100 - clamp((e.clientY - r.top) / r.height, 0, 1) * 100) });
  }
  function onFieldKey(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 10 : 2;
    const ds = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dv = e.key === 'ArrowDown' ? -step : e.key === 'ArrowUp' ? step : 0;
    if (!ds && !dv) return;
    e.preventDefault();
    commit({ ...hsv, s: clamp(hsv.s + ds, 0, 100), v: clamp(hsv.v + dv, 0, 100) });
  }
  const dropper = typeof window !== 'undefined' ? (window as unknown as { EyeDropper?: EyeDropperCtor }).EyeDropper : undefined;
  return <div className="color-pad">
    <div ref={field} className="color-pad-field" role="slider" tabIndex={0} data-tool="settings"
      aria-label={label + '饱和度与亮度'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(hsv.s)}
      aria-valuetext={`饱和度 ${Math.round(hsv.s)}%，亮度 ${Math.round(hsv.v)}%`}
      style={{ '--hue': String(hsv.h) } as React.CSSProperties}
      onPointerDown={e => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); fromPointer(e); }}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) fromPointer(e); }}
      onKeyDown={onFieldKey}>
      <span className="color-pad-knob" style={{ left: hsv.s + '%', top: 100 - hsv.v + '%', background: hsvToHex(hsv) }} />
    </div>
    <input type="range" className="color-pad-hue" aria-label={label + '色相'} min={0} max={359} value={Math.round(hsv.h)}
      onChange={e => commit({ ...hsv, h: Number(e.target.value) })} data-tool="settings" />
    <div className="color-pad-row">
      <span className="color-pad-chip" style={{ background: hex }} aria-hidden="true" />
      <input className="color-pad-hex" aria-label={label} maxLength={7} value={hex} spellCheck={false}
        onChange={e => { setHex(e.target.value); const parsed = normalizeHexColor(e.target.value); if (parsed) { setHsv(hexToHsv(parsed)); onChange(parsed); } }}
        onBlur={() => setHex(value)} data-tool="settings" />
      {dropper && <button type="button" className="color-pad-dropper" aria-label="屏幕取色" title="屏幕取色" data-tool="command"
        onClick={() => void new dropper().open().then(r => { const parsed = normalizeHexColor(r.sRGBHex); if (parsed) { setHsv(hexToHsv(parsed)); setHex(parsed); onChange(parsed); } }).catch(() => {})}>
        <Pipette size={14} />
      </button>}
    </div>
    <div className="color-pad-swatches" role="group" aria-label="常用颜色">
      {STYLE_PRESET_SWATCHES.map(s => <button key={s.id} type="button" title={s.label} aria-label={s.label + ' ' + s.hex}
        aria-pressed={normalizeHexColor(value) === s.hex} style={{ '--swatch': s.hex } as React.CSSProperties}
        onClick={() => { setHsv(hexToHsv(s.hex)); setHex(s.hex); onChange(s.hex); }} data-tool="command" />)}
    </div>
  </div>;
}

/** Number field whose label can be dragged horizontally to scrub the value; Shift drags finer. */
export function DragField({ label, name, value, placeholder, min, max, unit = 'px', strict, onChange }: {
  label: string; name?: string; value: number | null; placeholder?: number | string;
  min: number; max: number; unit?: string; strict?: boolean; onChange: (next: number | null) => void;
}) {
  const drag = useRef<{ x: number; start: number } | null>(null);
  const [text, setText] = useState<string | null>(null);
  const base = value ?? (typeof placeholder === 'number' ? placeholder : min);
  return <label className="drag-field">
    <span className="drag-field-grip" data-tool="settings" title="左右拖动调整，按住 Shift 更精细"
      onPointerDown={e => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setText(null); drag.current = { x: e.clientX, start: base }; }}
      onPointerMove={e => {
        const d = drag.current;
        if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        onChange(clamp(Math.round(d.start + (e.clientX - d.x) / (e.shiftKey ? 12 : 4)), min, max));
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <MoveHorizontal size={12} aria-hidden="true" />{label}
    </span>
    <span className="drag-field-input">
      <input type="number" aria-label={name ?? label} min={min} max={max} placeholder={placeholder === undefined ? '' : String(placeholder)}
        value={text ?? value ?? ''} onBlur={() => setText(null)}
        onChange={e => {
          const raw = e.target.value, next = raw === '' ? null : Number(raw);
          setText(raw);
          if (!strict) onChange(next);
          else if (next !== null && Number.isInteger(next) && next >= min && next <= max) onChange(next);
        }} data-tool="settings" />
      <small>{unit}</small>
    </span>
  </label>;
}

/** Scaled outline of a control with edge and corner handles for drag resizing. */
export function SizePad({ width, height, min, max, onResize }: {
  width: number; height: number; min: number; max: number; onResize: (w: number, h: number) => void;
}) {
  const stage = { w: 236, h: 104 };
  const scale = Math.min(1, stage.w / Math.max(width, 1), stage.h / Math.max(height, 1));
  const drag = useRef<{ x: number; y: number; w: number; h: number; scale: number; axis: 'x' | 'y' | 'xy' } | null>(null);
  function start(axis: 'x' | 'y' | 'xy') {
    return (e: PointerEvent<HTMLSpanElement>) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX, y: e.clientY, w: width, h: height, scale, axis };
    };
  }
  function move(e: PointerEvent<HTMLSpanElement>) {
    const d = drag.current;
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const fine = e.shiftKey ? 0.25 : 1;
    const w = d.axis === 'y' ? d.w : clamp(Math.round(d.w + (e.clientX - d.x) / d.scale * fine), min, max);
    const h = d.axis === 'x' ? d.h : clamp(Math.round(d.h + (e.clientY - d.y) / d.scale * fine), min, max);
    onResize(w, h);
  }
  function key(axis: 'x' | 'y' | 'xy') {
    return (e: KeyboardEvent<HTMLSpanElement>) => {
      const step = e.shiftKey ? 10 : 1;
      const dx = axis !== 'y' ? (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0) : 0;
      const dy = axis !== 'x' ? (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0) : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      onResize(clamp(width + dx, min, max), clamp(height + dy, min, max));
    };
  }
  const handle = (axis: 'x' | 'y' | 'xy', label: string) =>
    <span className={'size-pad-handle is-' + axis} role="slider" tabIndex={0} aria-label={label}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={axis === 'y' ? height : width}
      aria-valuetext={`${width} × ${height} px`} data-tool="settings"
      onPointerDown={start(axis)} onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }} onKeyDown={key(axis)} />;
  return <div className="size-pad">
    <div className="size-pad-box" style={{ width: Math.max(8, width * scale), height: Math.max(8, height * scale) }}>
      {handle('x', '拖动调整宽度')}
      {handle('y', '拖动调整高度')}
      {handle('xy', '拖动调整宽高')}
    </div>
    <small className="size-pad-readout">{width} × {height} px</small>
  </div>;
}

/**
 * Rate joystick: deflecting the knob moves the value continuously (further = faster),
 * releasing springs the knob back to centre while the value stays.
 */
export function Joystick({ label, x, y, rangeX, rangeY, unit = 'px', onMove, children }: {
  label: string; x: number; y: number; rangeX: number; rangeY: number; unit?: string;
  onMove: (x: number, y: number) => void; children?: ReactNode;
}) {
  const base = useRef<HTMLDivElement>(null);
  const [knob, setKnob] = useState({ x: 0, y: 0 });
  const live = useRef({ ax: 0, ay: 0, ex: 0, ey: 0, dx: 0, dy: 0, frame: 0, last: 0 });
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  useEffect(() => () => cancelAnimationFrame(live.current.frame), []);
  function tick(now: number) {
    const s = live.current;
    const dt = Math.min(64, now - (s.last || now)) / 1000;
    s.last = now;
    if (!s.dx && !s.dy) { s.frame = 0; return; }
    // Full deflection crosses the whole range in about one second.
    s.ax = clamp(s.ax + s.dx * rangeX * dt, -rangeX, rangeX);
    s.ay = clamp(s.ay + s.dy * rangeY * dt, -rangeY, rangeY);
    const rx = Math.round(s.ax), ry = Math.round(s.ay);
    if (rx !== s.ex || ry !== s.ey) { s.ex = rx; s.ey = ry; onMoveRef.current(rx, ry); }
    s.frame = requestAnimationFrame(tick);
  }
  function aim(e: PointerEvent<HTMLDivElement>) {
    const r = base.current!.getBoundingClientRect();
    const radius = r.width / 2;
    let dx = (e.clientX - r.left - radius) / radius, dy = (e.clientY - r.top - radius) / radius;
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    const dead = (v: number) => Math.abs(v) < 0.08 ? 0 : v * (e.shiftKey ? 0.25 : 1);
    live.current.dx = dead(dx); live.current.dy = dead(dy);
    setKnob({ x: dx, y: dy });
    const s = live.current;
    if (!s.frame) {
      Object.assign(s, { ax: x, ay: y, ex: x, ey: y, last: 0 });
      s.frame = requestAnimationFrame(tick);
    }
  }
  function release() {
    live.current.dx = 0; live.current.dy = 0;
    setKnob({ x: 0, y: 0 });
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 8 : 1;
    if (e.key === 'Home') { e.preventDefault(); onMove(0, 0); return; }
    const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
    const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
    if (!dx && !dy) return;
    e.preventDefault();
    onMove(clamp(x + dx, -rangeX, rangeX), clamp(y + dy, -rangeY, rangeY));
  }
  return <div className="joystick">
    <div ref={base} className="joystick-base" role="slider" tabIndex={0} aria-label={label}
      aria-valuemin={-rangeX} aria-valuemax={rangeX} aria-valuenow={x} aria-valuetext={`水平 ${x}${unit}，垂直 ${y}${unit}`}
      data-tool="settings"
      onPointerDown={e => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); aim(e); }}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) aim(e); }}
      onLostPointerCapture={release} onKeyDown={key}>
      <span className="joystick-dot" style={{ left: 50 + x / rangeX * 50 + '%', top: 50 + y / rangeY * 50 + '%' }} aria-hidden="true" />
      <span className="joystick-knob" style={{ transform: `translate(${knob.x * 34}px, ${knob.y * 34}px)` }} aria-hidden="true" />
    </div>
    <div className="joystick-side">
      <small>水平 {x}{unit} · 垂直 {y}{unit}</small>
      <small>推动摇杆持续移动，越远越快；方向键逐格微调。</small>
      <button type="button" disabled={!x && !y} onClick={() => onMove(0, 0)} data-tool="command">回中</button>
      {children}
    </div>
  </div>;
}
