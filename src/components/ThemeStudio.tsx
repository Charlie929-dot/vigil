import { ControlPhotoEditor } from './ControlPhotoEditor';
import { maxControlPhotos, photoStyle, type ControlPhoto } from '../engine/controlPhoto';
import { controlColors } from '../engine/controlColors';
import { GripVertical, MousePointer2, Pipette, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { controlSize, compileTheme, scopedSelector, controlSelector, cssLimit } from '../engine/themeCss';
import { showDialog, closeDialog } from './dialogLifecycle';
import { LookControls } from './LookControls';
import { alignments, ballDiameter, colorFields, launcherLimits, validLauncherStyle, launcherAreas, type LauncherArea, type LauncherEdit, type Look } from '../engine/themeOptions';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import type { Prefs } from '../engine/themePresets';
import './themeStudio.css';

function useMoveSurface() {
  const offset = useRef({ x: 0, y: 0 });
  return {
    onPointerDown(e: PointerEvent<HTMLElement>) {
      if (e.button !== 0) return;
      const rect = e.currentTarget.parentElement!.getBoundingClientRect();
      offset.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove(e: PointerEvent<HTMLElement>) {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const surface = e.currentTarget.parentElement!;
      const scale = surface.getBoundingClientRect().width / surface.offsetWidth;
      surface.style.setProperty('--move-scale', String(scale));
      surface.style.setProperty('--move-x', (e.clientX - offset.current.x) / scale + 'px');
      surface.style.setProperty('--move-y', (e.clientY - offset.current.y) / scale + 'px');
      surface.style.removeProperty('left');
      surface.style.removeProperty('top');
      surface.dataset.moved = '';
    },
  };
}

type ControlFrame = { width: number; height: number; radius: string };
function readFrame(el: Element): ControlFrame {
  const { width, height } = el.getBoundingClientRect();
  return { width, height, radius: getComputedStyle(el).borderTopLeftRadius };
}
export function ThemeStudio({ prefs, save, launch, onPicking, onLive, standalone, initialColors, initialFrame }: {
  initialFrame?: ControlFrame;
  initialColors?: Record<string, string>;
  standalone?: boolean;
  onLive: (value?: LauncherEdit) => void;
  onPicking: (active: boolean) => void;
  prefs: Prefs; save: (prefs: Prefs) => void | Promise<void>; launch: 'pick' | 'css' | LauncherArea | null;
}) {
  const css = prefs.css ?? '';
  const moveToolbar = useMoveSurface();
  const moveEditor = useMoveSurface();
  const [photoTab, showPhoto] = useState(false);
  const [loading, setLoading] = useState(false);
  const [frame, setFrame] = useState<ControlFrame>(initialFrame ?? { width: 62, height: 62, radius: '50%' });
  const [picture, setPicture] = useState<ControlPhoto>();
  const [busy, setBusy] = useState(false);
  const [part, setPart] = useState<LauncherArea>();
  const [look, setLook] = useState<Look>();
  const preview = { ...prefs };
  if (part) {
    if (look) preview[part] = look.custom && !validLauncherStyle(part, look.custom)
      ? { ...look, custom: prefs[part]?.custom } : look;
    else delete preview[part];
  }
  function pickPart(area: LauncherArea) {
    setPart(area);
    setLook(prefs[area]);
    dockLeft(false);
  }
  const [mode, setMode] = useState<'pick' | 'operate' | null>(null);
  const pick = mode === 'pick';
  const [draft, edit] = useState<string | null>(null);
  const [left, dockLeft] = useState(false);
  const [paused, pause] = useState(false);
  const [layout, setLayout] = useState({ width: 0, height: 0, row: false, align: '' });
  const [target, select] = useState('');
  const [fields, change] = useState<Record<string,string>>({});
  const [colors, setColors] = useState<Record<string, string>>({});
  const [error, report] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const open = draft !== null || !!part;
  const limits = part ? launcherLimits[part] : { radius: 99, font: 99 };
  const values: Record<string,string> = part ? look?.custom ?? {} : fields;
  function update(next: Record<string,string>) {
    if (!part) { change(next); return; }
    const patched = { ...look };
    if (Object.keys(next).length) patched.custom = next;
    else delete patched.custom;
    setLook(patched.palette || patched.shape || patched.custom || patched.photo ? patched : undefined);
  }
  useLayoutEffect(() => {
    if (!part) return;
    if (standalone) { setColors(initialColors ?? {}); return; }
    const selector = { ball: '.desktop-launcher', panel: '.quick-panel', panelDial: '.quick-panel .mini-dial', panelButton: '.timer-toggle' };
    const el = document.querySelector('.dev-desktop-stage ' + selector[part])
      ?? document.querySelector(selector[part]);
    if (el) { setColors(controlColors(el)); setFrame(readFrame(el)); }
  }, [part, standalone, initialColors]);
  useLayoutEffect(() => {
    if (!part || (look?.custom && !validLauncherStyle(part, look.custom))) return;
    onLive({ area: part, look });
  }, [part, look, onLive]);
  useLayoutEffect(() => {
    if (!part) return;
    return () => {
      onLive(undefined);
      if (pick) window.dispatchEvent(new Event('vigil-look-closed'));
    };
  }, [part, pick, onLive]);
  useLayoutEffect(() => { onPicking(pick && !open); }, [pick, open, onPicking]);
  useEffect(() => {
    if (!pick || open) return;
    return devDesktopBridge?.onNavigate(({ pickedLauncherArea: area }) => {
      if (area && Object.hasOwn(launcherAreas, area)) pickPart(area);
    });
  }, [pick, open, prefs]);
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el || !pick || !part) return;
    const place = () => {
      const host = document.querySelector(part === 'ball' ? '.dev-ball-host' : '.dev-panel-host');
      if (!host || el.hasAttribute('data-moved')) return;
      const r = host.getBoundingClientRect();
      const available = Math.max(r.left, innerWidth - r.right) - 18;
      const beside = available >= 252;
      el.style.width = beside ? Math.min(394, available) + 'px' : '';
      const above = r.top > innerHeight - r.bottom;
      el.style.maxHeight = beside ? '' : Math.max(195, (above ? r.top : innerHeight - r.bottom) - 14) + 'px';
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const x = !beside ? (innerWidth - width) / 2 : r.left < innerWidth - r.right ? r.right + 8 : r.left - width - 8;
      const y = beside ? r.top + (r.height - height) / 2 : above ? r.top - height - 6 : r.bottom + 6;
      el.style.margin = '0';
      el.style.left = Math.max(4, Math.min(innerWidth - width - 12, x)) + 'px';
      el.style.top = Math.max(4, Math.min(innerHeight - height - 8, y)) + 'px';
    };
    const observer = new ResizeObserver(place);
    const host = document.querySelector(part === 'ball' ? '.dev-ball-host' : '.dev-panel-host');
    const anchor = new MutationObserver(place);
    if (host) {
      observer.observe(host);
      anchor.observe(host, { attributes: true, attributeFilter: ['style'] });
    }
    observer.observe(el);
    window.addEventListener('resize', place);
    return () => { anchor.disconnect(); observer.disconnect(); window.removeEventListener('resize', place); };
  }, [pick, part]);
  const width = parseFloat(values.width || values.diameter) || frame.width || 1;
  const height = parseFloat(values.height || values.diameter) || frame.height || 1;
  const ratio = Math.max(.001, Math.min(1000, width / height));
  const radius = values['border-radius'] || frame.radius;
  const round = radius.endsWith('%') ? radius : (parseFloat(radius) || 0) * 100 / width + '% / ' + (parseFloat(radius) || 0) * 100 / height + '%';
  const photo = part ? look?.photo : picture;
  function updatePhoto(next?: ControlPhoto) {
    if (!part) { setPicture(next); return; }
    const patch = { ...look };
    if (next) patch.photo = next;
    else delete patch.photo;
    setLook(patch.photo || patch.custom || patch.shape || patch.palette ? patch : undefined);
  }
  const photos = { ...prefs.photos };
  if (target) {
    if (picture) photos[target] = { ...picture, frame: ratio };
    else delete photos[target];
  }
  const extra = Object.entries(fields).map(([k,v]) => k + ': ' + v + ';').join(' ');
  const text = (draft ?? css) + (extra ? '\n' + target + ' { ' + extra + ' }' : '');
  let compiled = '', issue = '';
  try { compiled = compileTheme(text); }
  catch (e) { issue = (e as Error).message; compiled = compileTheme(css); }

  if (Object.keys(photos).length > maxControlPhotos) issue = '最多可设置 ' + maxControlPhotos + ' 个控件背景，请先移除一张。';
  try {
    for (const [selector, image] of Object.entries(photos)) {
      const style = photoStyle(image);
      compiled += scopedSelector(selector) + '{background-image:' + style.backgroundImage +
        ' !important;background-size:' + style.backgroundSize + ' !important;background-position:' +
        style.backgroundPosition + ' !important;background-repeat:no-repeat !important}';
    }
  } catch { issue = '这个控件暂不支持图片背景。'; }
  if (part && look?.custom && !validLauncherStyle(part, look.custom)) {
    issue = (part === 'ball' ? '直径 ' + ballDiameter.min + '–' + ballDiameter.max + ' px，' : '') + '字号范围为 10–' + limits.font + ' px' + (limits.radius ? '，圆角范围为 0–' + limits.radius + ' px' : '') + '。';
  }
  useEffect(() => {
    if (!launch) return;
    if (launch !== 'pick' && launch !== 'css') pickPart(launch);
    if (launch === 'pick') setMode('pick');
    if (launch === 'css') { setMode(null); dockLeft(false); edit(css); }
  }, [launch]);
  useLayoutEffect(() => {
    if (!open) return;
    const el = dialog.current;
    showDialog(el);
    return () => { closeDialog(el); };
  }, [open]);
  useEffect(() => {
    if (open) return;
    let highlighted: Element | null = null;
    function clear() { highlighted?.removeAttribute('data-inspecting'); }
    function inspect(e: MouseEvent) {
      if (!(e.target instanceof Element)) return;
      if (e.target.closest('.theme-tools')) { clear(); return; }
      const navigate = e.target.closest('[data-theme-navigate]');
      if ((!pick && !(e.altKey && e.shiftKey)) || (mode && (e.ctrlKey || navigate))) {
        clear();
        return;
      }
      const el = e.target.closest('button,input,select,textarea,a,summary,[role=button]') ?? e.target.closest('svg')?.parentElement ?? e.target;
      if (!el.closest('.vigil-shell,.zen-backdrop,.finder,.drawer-panel,.modal-card') || el.closest('.look-editor,.emergency-modal')) {
        clear(); return;
      }
      if (e.type === 'pointermove') {
        clear(); highlighted = el; el.setAttribute('data-inspecting',''); return;
      }
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.type !== 'click') return;
      clear(); change({}); report('');
      dockLeft(el.getBoundingClientRect().left > window.innerWidth / 2);
      const computed = getComputedStyle(el);
      const row = computed.display.includes('flex') && computed.flexDirection === 'row';
      const justify = computed.justifyContent;
      setLayout({
        width: Math.round(parseFloat(computed.width)), height: Math.round(parseFloat(computed.height)), row,
        align: row ? ({ 'flex-start': 'left', 'flex-end': 'right', center: 'center' }[justify] ?? '') : computed.textAlign,
      });
      setColors(controlColors(el));
      const selector = controlSelector(el);
      setFrame(readFrame(el));
      setPicture(Object.hasOwn(prefs.photos ?? {}, selector) ? prefs.photos?.[selector] : undefined);
      select(selector); edit(css);
    }
    function key(e: KeyboardEvent) {
      if (e.altKey && e.shiftKey && e.code === 'KeyR') {
        e.preventDefault(); e.stopImmediatePropagation(); pause(prev => !prev); return;
      }
      if (mode && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); setMode(null); }
      if (e.altKey && e.shiftKey && e.code === 'KeyS') { e.preventDefault(); setMode(mode ? null : 'pick'); }
    }
    const events = ['pointermove','pointerdown','mousedown','pointerup','mouseup','click'] as const;
    for (const name of events) window.addEventListener(name, inspect, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', clear);
    return () => {
      clear();
      for (const name of events) window.removeEventListener(name, inspect, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('keyup', clear);
    };
  }, [mode, pick, open, css, prefs.photos]);
  function setPixels(prop: string, value: string) {
    const next = { ...values };
    if (value) next[prop] = value + 'px';
    else delete next[prop];
    update(next);
  }
  function alignContent(align: keyof typeof alignments) {
    if (part === 'ball') { update({ ...values, align }); return; }
    const next = { ...values, 'text-align': align };
    if (layout.row) Object.assign(next, { 'justify-content': { left: 'flex-start', center: 'center', right: 'flex-end' }[align] });
    update(next);
  }
  const aligned = part === 'ball' ? values.align ?? 'center' : values['text-align'] ?? layout.align;
  function close() {
    if (standalone) { window.close(); return; }
    showPhoto(false); setPicture(undefined); setPart(undefined); edit(null); select(''); change({}); report('');
  }
  return <>
    <style>{paused && draft === null ? '' : compiled}</style>
    {paused && !open && !mode && <button className="theme-tools pick-hint" onClick={() => pause(false)} data-tool="command">CSS 已暂停 · 恢复</button>}
    {mode && <div hidden={open} className="theme-tools pick-hint theme-picker" role="group" aria-label="控件外观">
      <span data-tool="command" className="picker-grip" title="移动工具栏"
        {...moveToolbar}><GripVertical size={16} /></span>
      <button aria-pressed={!pick} onClick={() => setMode('operate')} data-tool="command">
        <MousePointer2 size={17} />操作
      </button>
      <button aria-pressed={pick} onClick={() => setMode('pick')} title="按住 Ctrl 临时操作" data-tool="command">
        <Pipette size={17} />点选
      </button>
      <button aria-label="退出点选" title="退出点选 (Esc)" onClick={() => setMode(null)} data-tool="command">
        <X size={16} /><kbd>Esc</kbd>
      </button>
    </div>}
    {open && <dialog className="theme-tools theme-studio" aria-labelledby="studio-heading" ref={dialog}
      data-sidecar={part ? true : undefined} data-left={left && !!target || undefined} onCancel={e => { e.preventDefault(); if (!busy) close(); }} onKeyDown={e => e.stopPropagation()}>
      <h2 id="studio-heading" {...(standalone ? {} : moveEditor)} title="拖动编辑器" data-tool="command">
        <GripVertical size={17}/>{part ? launcherAreas[part] : target ? '控件样式' : '自定义 CSS'}
      </h2>
      <div className="studio-body">
        {(target || part) && <div className="photo-tabs" role="group" aria-label="编辑内容">
          <button aria-pressed={!photoTab} onClick={() => showPhoto(false)} data-tool="command">外观</button>
          <button aria-pressed={photoTab} onClick={() => showPhoto(true)} data-tool="command">图片背景{photo ? ' · 已设置' : ''}</button>
        </div>}
        {photoTab ? <>
          <ControlPhotoEditor photo={photo} change={updatePhoto} frame={ratio} radius={round} loading={setLoading}/>
          {loading && <small role="status">正在处理图片…</small>}
        </> : <>
        {(target || part) && <div className="theme-fields" data-ball={part === 'ball' || undefined}>
          {Object.entries(colorFields).map(([k,label]) =>
            <label key={k}>{label}<input type="color" value={values[k] || colors[k] || '#000000'}
              onChange={e => update({...values,[k]:e.target.value})} data-tool="settings" /></label>)}
          {!!limits.radius && <label>圆角<input type="number" min="0" max={limits.radius} placeholder="px"
            value={values['border-radius']?.slice(0,-2) ?? ''} onChange={e => setPixels('border-radius', e.target.value)} data-tool="settings" /></label>}
          <label>字号<input type="number" min="10" max={limits.font} placeholder="px"
            value={values['font-size']?.slice(0,-2) ?? ''} onChange={e => setPixels('font-size', e.target.value)} data-tool="settings" /></label>
          {part === 'ball' && <label>直径 (px)<input type="number" min={ballDiameter.min} max={ballDiameter.max}
            placeholder={String(ballDiameter.default)} value={values.diameter?.slice(0,-2) ?? ''}
            onChange={e => setPixels('diameter', e.target.value)} data-tool="settings" /></label>}
          {target && (['width','height'] as const).map(key => <label key={key}>{key === 'width' ? '宽度' : '高度'} (px)
            <input type="number" min={controlSize.min} max={controlSize.max} placeholder={String(layout[key] || '自动')}
              value={values[key]?.slice(0,-2) ?? ''} onChange={e => setPixels(key, e.target.value)} data-tool="settings" /></label>)}
        </div>}
        {(part === 'ball' || target) && <div className="look-line studio-align">
          <span>{part ? '球体对齐' : '内容对齐'}</span>
          <div className="look-shapes" role="group" aria-label={part ? '球体对齐' : '内容对齐'}>
            {(Object.keys(alignments) as Array<keyof typeof alignments>).map(id =>
              <button key={id} aria-pressed={aligned === id} onClick={() => alignContent(id)} data-tool="command">{alignments[id]}</button>)}
          </div>
        </div>}
        {part ? <>
          <div className="look-line">
            <small>{part === 'ball' ? '直径 ' + ballDiameter.min + '–' + ballDiameter.max : launcherAreas[part]} · 字号 10–{limits.font} px</small>
            <button disabled={!look?.custom} onClick={() => update({})} data-tool="command">重置自定义</button>
          </div>
          <LookControls prefs={preview} area={part} change={patch => setLook({ ...look, ...patch })}/>
          {look?.custom && <small>自定义值优先于预设。</small>}
        </> : <details open={!target} className="studio-css">
            <summary data-tool="command">自定义 CSS</summary>
            {target && <code>{target}</code>}
            {extra && <button onClick={() => { edit(text); change({}); }} data-tool="command">写入下方 CSS</button>}
            <textarea aria-label="自定义 CSS" spellCheck={false} maxLength={cssLimit} value={draft ?? ''}
              placeholder=".ag-primary-btn { background: #c2ddda; border-radius: 14px; }"
              onChange={e => edit(e.target.value)} data-tool="settings" />
            <small>实时预览 · 支持颜色、背景、边框、圆角、宽高、对齐、字号、字重、间距与阴影。不能加载外部资源。</small>
            <button onClick={() => { edit(''); change({}); }} data-tool="command">清空样式</button>
          </details>}
        </>}
      </div>
      {(issue || error) && <small role="alert">{issue || error}</small>}
      <footer>{part && <button disabled={!look} onClick={() => setLook(undefined)} data-tool="command">跟随上级</button>}
        <button disabled={busy} onClick={close} data-tool="command">取消</button>
        <button className="btn btn-primary" disabled={busy || loading || !!issue} onClick={async () => {
          setBusy(true);
          try { await save(part ? preview : { ...prefs, css: text, photos: Object.keys(photos).length ? photos : undefined }); if (!part) pause(false); close(); } catch { report('保存失败，请检查本机存储空间。'); } finally { setBusy(false); }
        }} data-tool="command">保存样式</button></footer>
    </dialog>}
  </>;
}
