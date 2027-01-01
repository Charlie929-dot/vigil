import { ControlPhotoEditor } from './ControlPhotoEditor';
import { maxControlPhotos, photoStyle, type ControlPhoto } from '../engine/controlPhoto';
import { controlColors } from '../engine/controlColors';
import { AppWindow, GripVertical, Image as ImageIcon, Move, MousePointer2, Palette, Pipette, Redo2, Scaling, Undo2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { controlShift, controlSize, compileTheme, scopedSelector, controlSelector, readControlRule, writeControlRule } from '../engine/themeCss';
import { LookControls } from './LookControls';
import { alignments, ballDiameter, colorFields, launcherLimits, validLauncherStyle, launcherAreas, type LauncherArea, type LauncherEdit, type Look } from '../engine/themeOptions';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import { DEFAULT_STYLE_STUDIO, isStyleStudioCustomized, type StyleStudioConfig } from '../engine/styleStudio';
import { record, redo, startHistory, undo, type History } from '../engine/styleHistory';
import type { Prefs } from '../engine/themePresets';
import { ColorPad, DragField, Joystick, SizePad } from './StyleTools';
import { StyleStudioTools, type StudioTool } from './StyleStudioPanel';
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

const toolMeta: Record<StudioTool, { label: string; icon: typeof Palette }> = {
  color: { label: '调色', icon: Palette },
  size: { label: '大小', icon: Scaling },
  move: { label: '位置', icon: Move },
  photo: { label: '背景图', icon: ImageIcon },
};

type ControlFrame = { width: number; height: number; radius: string };
function readFrame(el: Element): ControlFrame {
  const { width, height } = el.getBoundingClientRect();
  return { width, height, radius: getComputedStyle(el).borderTopLeftRadius };
}
const px = (value?: string) => value ? parseFloat(value) : null;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const typing = (el: Element | null) => !!el && (el.matches('textarea,[contenteditable=""],[contenteditable=true]')
  || (el.matches('input') && !el.closest('.theme-tools')));

type Looks = Partial<Record<LauncherArea, Look | undefined>>;
/** Every unsaved edit made while the toolbox is open, across controls, the window look and launcher parts. */
type Session = { css: string; photos: Record<string, ControlPhoto>; whole?: StyleStudioConfig; looks?: Looks };
type View = 'target' | 'whole' | 'part';

export function ThemeStudio({ prefs, save, launch, onPicking, onLive, standalone, initialColors, initialFrame, studio, theme = 'day', onStudioPreview, saveStudio }: {
  initialFrame?: ControlFrame;
  initialColors?: Record<string, string>;
  standalone?: boolean;
  onLive: (edits?: LauncherEdit[]) => void;
  onPicking: (active: boolean) => void;
  prefs: Prefs; save: (prefs: Prefs) => void | Promise<void>; launch: 'pick' | LauncherArea | null;
  studio?: StyleStudioConfig;
  theme?: 'day' | 'night';
  onStudioPreview?: (draft?: StyleStudioConfig) => void;
  saveStudio?: (next: StyleStudioConfig) => void;
}) {
  const css = prefs.css ?? '';
  const moveToolbar = useMoveSurface();
  const moveEditor = useMoveSurface();
  const [tool, setTool] = useState<StudioTool>('color');
  const [colorKey, setColorKey] = useState<keyof typeof colorFields>('background-color');
  const [loading, setLoading] = useState(false);
  const [frame, setFrame] = useState<ControlFrame>(initialFrame ?? { width: 62, height: 62, radius: '50%' });
  const [busy, setBusy] = useState(false);
  const [book, setBook] = useState<History<Session> | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [part, setPart] = useState<LauncherArea>();
  const [mode, setMode] = useState<'pick' | 'operate' | null>(null);
  const pick = mode === 'pick';
  const [paused, pause] = useState(false);
  const [layout, setLayout] = useState({ width: 0, height: 0, font: 0, row: false, align: '', movable: true });
  const [target, select] = useState('');
  const [colors, setColors] = useState<Record<string, string>>({});
  const [error, report] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const anchor = useRef<DOMRect | null>(null);
  const pinned = useRef<Element | null>(null);
  const session = book?.now;
  const open = view !== null;
  const looks = session?.looks;
  const look = part ? looks?.[part] : undefined;
  const whole = view === 'whole' ? session?.whole ?? studio ?? DEFAULT_STYLE_STUDIO : undefined;
  /** Out-of-range sizes keep showing the saved size until they become valid again. */
  const shown = (area: LauncherArea, value?: Look) => value?.custom && !validLauncherStyle(area, value.custom)
    ? { ...value, custom: prefs[area]?.custom } : value;
  const preview = { ...prefs };
  if (part) {
    if (look) preview[part] = shown(part, look);
    else delete preview[part];
  }
  const limits = part ? launcherLimits[part] : { radius: 99, font: 99 };
  const values: Record<string, string> = part ? look?.custom ?? {} : target && session ? readControlRule(session.css, target) : {};

  function base(): Session { return { css, photos: { ...prefs.photos } }; }
  function begin(patch: (s: Session) => Session = s => s) {
    setBook(h => {
      const now = patch(h?.now ?? base());
      return h ? { ...h, now } : startHistory(now);
    });
  }
  function commit(key: string, change: (s: Session) => Session) {
    setBook(h => h && record(h, change(h.now), key, Date.now()));
  }
  function pin(el: Element | null) {
    pinned.current?.removeAttribute('data-theme-editing');
    pinned.current = el;
    el?.setAttribute('data-theme-editing', '');
  }
  useEffect(() => () => pin(null), []);

  function fresh() {
    if (open) return;
    setTool('color');
    setColorKey('background-color');
  }
  function pickPart(area: LauncherArea) {
    fresh();
    pin(null);
    select('');
    box.current?.removeAttribute('data-moved');
    setPart(area);
    setView('part');
    begin(s => s.looks && Object.hasOwn(s.looks, area) ? s : { ...s, looks: { ...s.looks, [area]: prefs[area] } });
  }
  useLayoutEffect(() => {
    if (!part) return;
    if (standalone) {
      setColors(initialColors ?? {});
      if (initialFrame) setFrame(initialFrame);
      return;
    }
    const selector = { ball: '.desktop-launcher', panel: '.quick-panel', panelDial: '.quick-panel .mini-dial', panelButton: '.timer-toggle' };
    const el = document.querySelector('.dev-desktop-stage ' + selector[part])
      ?? document.querySelector(selector[part]);
    if (el) { setColors(controlColors(el)); setFrame(readFrame(el)); }
  }, [part, standalone, initialColors, initialFrame]);
  useLayoutEffect(() => {
    if (looks) onLive((Object.keys(looks) as LauncherArea[]).map(area => ({ area, look: shown(area, looks[area]) })));
  }, [looks, onLive]);
  const editingLauncher = !!looks;
  useLayoutEffect(() => {
    if (!editingLauncher) return;
    return () => {
      onLive(undefined);
      window.dispatchEvent(new Event('vigil-look-closed'));
    };
  }, [editingLauncher, onLive]);
  useLayoutEffect(() => { onStudioPreview?.(session?.whole); }, [session?.whole, onStudioPreview]);
  useEffect(() => () => onStudioPreview?.(undefined), [onStudioPreview]);
  useLayoutEffect(() => { onPicking(pick); }, [pick, onPicking]);
  useEffect(() => {
    if (!pick) return;
    return devDesktopBridge?.onNavigate(({ pickedLauncherArea: area }) => {
      if (area && Object.hasOwn(launcherAreas, area)) pickPart(area);
    });
  }, [pick, open, prefs]);

  function changeLook(key: string, change: (current?: Look) => Look | undefined) {
    if (!part) return;
    const area = part;
    commit('look:' + area + ':' + key, s => {
      const patched = change(s.looks?.[area]);
      const kept = patched && (patched.palette || patched.shape || patched.custom || patched.photo) ? patched : undefined;
      return { ...s, looks: { ...s.looks, [area]: kept } };
    });
  }
  function update(next: Record<string, string>) {
    const key = [...new Set([...Object.keys(next), ...Object.keys(values)])].filter(k => next[k] !== values[k]).join();
    if (part) {
      changeLook(key, current => {
        const patched = { ...current };
        if (Object.keys(next).length) patched.custom = next;
        else delete patched.custom;
        return patched;
      });
      return;
    }
    if (target) commit(target + ':' + key, s => ({ ...s, css: writeControlRule(s.css, target, next) }));
  }
  const width = parseFloat(values.width || values.diameter) || frame.width || 1;
  const height = parseFloat(values.height || values.diameter) || frame.height || 1;
  const ratio = Math.max(.001, Math.min(1000, width / height));
  const radius = values['border-radius'] || frame.radius;
  const round = radius.endsWith('%') ? radius : (parseFloat(radius) || 0) * 100 / width + '% / ' + (parseFloat(radius) || 0) * 100 / height + '%';
  const photo = part ? look?.photo : target ? session?.photos[target] : undefined;
  function updatePhoto(next?: ControlPhoto) {
    if (part) {
      changeLook('photo', current => {
        const patch = { ...current };
        if (next) patch.photo = next;
        else delete patch.photo;
        return patch;
      });
      return;
    }
    if (!target) return;
    commit(target + ':photo', s => {
      const photos = { ...s.photos };
      if (next) photos[target] = next;
      else delete photos[target];
      return { ...s, photos };
    });
  }
  /** The photo crop follows the control's current aspect ratio, fixed once the control is left. */
  function framed(s: Session): Session {
    if (!target || !s.photos[target]) return s;
    return { ...s, photos: { ...s.photos, [target]: { ...s.photos[target], frame: ratio } } };
  }
  const working = session ? framed(session) : null;
  const text = working?.css ?? css;
  const photos = working?.photos ?? prefs.photos ?? {};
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
  if (view === 'whole') issue = '';
  useEffect(() => {
    if (!launch) return;
    if (launch !== 'pick') pickPart(launch);
    else setMode('pick');
  }, [launch]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    try { if (!el.matches(':popover-open')) el.showPopover(); } catch { /* Shown in place without the top layer. */ }
    return () => { try { if (el.matches(':popover-open')) el.hidePopover(); } catch { /* Already detached. */ } };
  }, [open]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !open || standalone) return;
    // Launcher parts sit beside the whole ball-and-panel cluster so the other parts stay clickable.
    const cluster = () => {
      const rects = part ? [...document.querySelectorAll('.dev-ball-host, .dev-panel-host')]
        .map(host => host.getBoundingClientRect()).filter(r => r.width + r.height > 0) : [];
      if (!rects.length) return null;
      const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
      return new DOMRect(left, top, Math.max(...rects.map(r => r.right)) - left, Math.max(...rects.map(r => r.bottom)) - top);
    };
    let placed = false;
    const place = () => {
      if (el.hasAttribute('data-moved')) return;
      const r = cluster() ?? anchor.current;
      if (placed && part && r) {
        const own = el.getBoundingClientRect();
        const visible = own.left >= 0 && own.top >= 0 && own.right <= innerWidth && own.bottom <= innerHeight;
        if (visible && (own.right <= r.left || own.left >= r.right || own.bottom <= r.top || own.top >= r.bottom)) return;
      }
      placed = true;
      const gap = 8;
      el.style.margin = '0';
      el.style.maxHeight = '';
      const width = el.offsetWidth;
      let height = el.offsetHeight;
      let x = (innerWidth - width) / 2, y = (innerHeight - height) / 2;
      if (r && r.width + r.height > 0) {
        const right = innerWidth - r.right;
        if (Math.max(r.left, right) - gap * 2 >= width) {
          x = right >= width + gap * 2 ? r.right + gap : r.left - width - gap;
          y = r.top + (r.height - height) / 2;
        } else {
          const up = r.top > innerHeight - r.bottom;
          el.style.maxHeight = Math.max(part ? 195 : 380, (up ? r.top : innerHeight - r.bottom) - gap * 2) + 'px';
          height = el.offsetHeight;
          x = r.left + (r.width - width) / 2;
          y = up ? r.top - height - gap : r.bottom + gap;
        }
      }
      el.style.left = Math.max(gap, Math.min(innerWidth - width - gap, x)) + 'px';
      el.style.top = Math.max(gap, Math.min(innerHeight - height - gap, y)) + 'px';
    };
    place();
    let frame = 0;
    const later = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    const observer = new ResizeObserver(later);
    const stage = part ? document.querySelector('.dev-ball-host')?.parentElement : null;
    const moved = new MutationObserver(later);
    if (stage) moved.observe(stage, { childList: true, attributes: true, attributeFilter: ['style'], subtree: false });
    for (const host of part ? document.querySelectorAll('.dev-ball-host, .dev-panel-host') : []) moved.observe(host, { attributes: true, attributeFilter: ['style'] });
    observer.observe(el);
    window.addEventListener('resize', later);
    return () => { cancelAnimationFrame(frame); moved.disconnect(); observer.disconnect(); window.removeEventListener('resize', later); };
  }, [open, part, standalone, target, view]);

  function pickControl(el: Element) {
    report('');
    const computed = getComputedStyle(el);
    const row = computed.display.includes('flex') && computed.flexDirection === 'row';
    const justify = computed.justifyContent;
    const selector = controlSelector(el);
    const rule = readControlRule(session?.css ?? css, selector);
    setLayout({
      width: Math.round(parseFloat(computed.width)), height: Math.round(parseFloat(computed.height)),
      font: Math.round(parseFloat(computed.fontSize)) || 0, row,
      align: row ? ({ 'flex-start': 'left', 'flex-end': 'right', center: 'center' }[justify] ?? '') : computed.textAlign,
      // Controls that already position themselves with translate would jump if it were replaced.
      movable: !!rule.translate || !computed.translate || computed.translate === 'none',
    });
    setColors(controlColors(el));
    setFrame(readFrame(el));
    anchor.current = el.getBoundingClientRect();
    box.current?.removeAttribute('data-moved');
    fresh();
    begin(framed);
    select(selector);
    setPart(undefined);
    setView('target');
    pin(el);
  }
  function openWhole() {
    if (standalone || !saveStudio) return;
    anchor.current = document.querySelector('.theme-picker')?.getBoundingClientRect() ?? null;
    box.current?.removeAttribute('data-moved');
    fresh();
    begin(s => ({ ...framed(s), whole: s.whole ?? studio ?? DEFAULT_STYLE_STUDIO }));
    setPart(undefined);
    setView('whole');
    pin(null);
  }
  function close() {
    if (standalone) { window.close(); return; }
    pin(null);
    setBook(null); setView(null); setPart(undefined); select(''); report('');
  }
  async function saveAll() {
    if (!working) return;
    setBusy(true);
    try {
      if (working.whole && !same(working.whole, studio ?? DEFAULT_STYLE_STUDIO)) saveStudio?.(working.whole);
      const next: Prefs = { ...prefs };
      for (const area of Object.keys(working.looks ?? {}) as LauncherArea[]) {
        const value = working.looks![area];
        if (value) next[area] = value;
        else delete next[area];
      }
      if (working.css !== css || !same(working.photos, prefs.photos ?? {})) {
        next.css = working.css;
        next.photos = Object.keys(working.photos).length ? working.photos : undefined;
      }
      // The launcher window's prefs already carry its unsaved previews, so it always hands them over.
      if (standalone || !same(next, prefs)) await save(next);
      pause(false);
      close();
    } catch { report('保存失败，请检查本机存储空间。'); } finally { setBusy(false); }
  }
  const canUndo = !!book?.past.length, canRedo = !!book?.future.length;
  const stepBack = () => setBook(h => h && undo(h));
  const stepForward = () => setBook(h => h && redo(h));

  const handlers = useRef({ inspect(_: MouseEvent) {}, key(_: KeyboardEvent) {}, clear() {} });
  const lit = useRef<Element | null>(null);
  handlers.current = {
    clear() { lit.current?.removeAttribute('data-inspecting'); lit.current = null; },
    inspect(e) {
      const { clear } = handlers.current;
      if (!(e.target instanceof Element)) { clear(); return; }
      if (e.target.closest('.theme-tools')) { clear(); return; }
      const navigate = e.target.closest('[data-theme-navigate]');
      if ((!pick && !(e.altKey && e.shiftKey)) || (mode && (e.ctrlKey || navigate))) { clear(); return; }
      const el = e.target.closest('button,input,select,textarea,a,summary,[role=button]') ?? e.target.closest('svg')?.parentElement ?? e.target;
      if (!el.closest('.vigil-shell,.zen-backdrop,.finder,.drawer-panel,.modal-card') || el.closest('.look-editor,.emergency-modal')) {
        clear(); return;
      }
      if (e.type === 'pointermove') {
        if (lit.current === el) return;
        clear(); lit.current = el; el.setAttribute('data-inspecting', ''); return;
      }
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.type !== 'click') return;
      clear();
      pickControl(el);
    },
    key(e) {
      if (e.altKey && e.shiftKey && e.code === 'KeyR') {
        e.preventDefault(); e.stopImmediatePropagation(); pause(prev => !prev); return;
      }
      if (e.altKey && e.shiftKey && e.code === 'KeyS') { e.preventDefault(); setMode(mode ? null : 'pick'); return; }
      if (!mode && !open) return;
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (open) { if (!busy) close(); }
        else setMode(null);
        return;
      }
      const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
      if (!ctrl || typing(document.activeElement)) return;
      const key = e.key.toLowerCase();
      if (book && (key === 'z' || key === 'y')) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (key === 'y' || e.shiftKey) stepForward(); else stepBack();
      } else if (key === 'a' && mode && !e.shiftKey && saveStudio && !standalone
        && !document.activeElement?.matches('input,textarea,select,[contenteditable]')) {
        e.preventDefault(); e.stopImmediatePropagation(); openWhole();
      }
    },
  };
  useEffect(() => {
    const inspect = (e: MouseEvent) => handlers.current.inspect(e);
    const key = (e: KeyboardEvent) => handlers.current.key(e);
    const clear = () => handlers.current.clear();
    const events = ['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'] as const;
    for (const name of events) window.addEventListener(name, inspect, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', clear);
    return () => {
      clear();
      for (const name of events) window.removeEventListener(name, inspect, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('keyup', clear);
    };
  }, []);
  useEffect(() => { if (!mode) handlers.current.clear(); }, [mode]);

  function setPixels(prop: string, value: number | null) {
    const next = { ...values };
    if (value !== null) next[prop] = value + 'px';
    else delete next[prop];
    update(next);
  }
  const [shiftX = 0, shiftY = 0] = (values.translate ?? '').split(/\s+/).filter(Boolean).map(v => parseInt(v) || 0);
  function shift(x: number, y: number) {
    const next = { ...values };
    if (x || y) next.translate = (x ? x + 'px' : '0') + ' ' + (y ? y + 'px' : '0');
    else delete next.translate;
    update(next);
  }
  function alignContent(align: keyof typeof alignments) {
    if (part === 'ball') { update({ ...values, align }); return; }
    const next = { ...values, 'text-align': align };
    if (layout.row) Object.assign(next, { 'justify-content': { left: 'flex-start', center: 'center', right: 'flex-end' }[align] });
    update(next);
  }
  const aligned = part === 'ball' ? values.align ?? 'center' : values['text-align'] ?? layout.align;
  const tools: StudioTool[] = whole || target || part === 'ball' ? ['color', 'size', 'move', 'photo'] : ['color', 'size', 'photo'];
  const active = tools.includes(tool) ? tool : 'color';
  const canReset = whole ? isStyleStudioCustomized(whole) : part ? !!look : !!Object.keys(values).length || !!photo;
  function reset() {
    if (whole) commit('whole:reset', s => ({ ...s, whole: DEFAULT_STYLE_STUDIO }));
    else if (part) changeLook('reset', () => undefined);
    else if (target) commit(target + ':reset', s => {
      const photos = { ...s.photos };
      delete photos[target];
      return { ...s, css: writeControlRule(s.css, target, {}), photos };
    });
  }
  const hint = (label: string) => <kbd aria-hidden="true">{label}</kbd>;
  return <>
    <style>{paused && !session ? '' : compiled}</style>
    {paused && !open && !mode && <button className="theme-tools pick-hint" onClick={() => pause(false)} data-tool="command">CSS 已暂停 · 恢复</button>}
    {mode && <div className="theme-tools pick-hint theme-picker" role="group" aria-label="控件外观">
      <span data-tool="command" className="picker-grip" title="移动工具栏" {...moveToolbar}><GripVertical size={15} /></span>
      <button aria-label="操作" aria-pressed={!pick} onClick={() => setMode('operate')} title="正常操作页面；点选时按住 Ctrl 点击也可临时操作" data-tool="command">
        <MousePointer2 size={17} />{hint('Ctrl+点击')}
      </button>
      <button aria-label="点选" aria-pressed={pick} onClick={() => setMode('pick')} title="点击任意控件，在旁边打开它支持的工具" data-tool="command">
        <Pipette size={17} />{hint('点击')}
      </button>
      {saveStudio && !standalone && <button aria-label="整体" aria-pressed={view === 'whole'} aria-keyshortcuts="Control+A" onClick={openWhole} title="整体外观：主题色、界面缩放、悬浮球位置与窗口背景" data-tool="command">
        <AppWindow size={17} />{hint('Ctrl+A')}
      </button>}
      <i className="picker-divider" aria-hidden="true" />
      <button aria-label="撤销" aria-keyshortcuts="Control+Z" disabled={!canUndo} onClick={stepBack} title="撤销" data-tool="command">
        <Undo2 size={17} />{hint('Ctrl+Z')}
      </button>
      <button aria-label="恢复" aria-keyshortcuts="Control+Y" disabled={!canRedo} onClick={stepForward} title="恢复" data-tool="command">
        <Redo2 size={17} />{hint('Ctrl+Y')}
      </button>
      <i className="picker-divider" aria-hidden="true" />
      <button aria-label="退出点选" title={open ? '退出点选并放弃未保存的改动' : '退出点选'} onClick={() => { close(); setMode(null); }} data-tool="command">
        <X size={16} />{hint('Esc')}
      </button>
    </div>}
    {open && <div ref={box} popover="manual" role="dialog" aria-modal="false" className="theme-tools theme-studio" aria-labelledby="studio-heading"
      data-sidecar={part ? true : undefined} onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation(); }}>
      <h2 id="studio-heading" {...(standalone ? {} : moveEditor)} title="拖动工具箱" data-tool="command">
        <GripVertical size={16}/>{whole ? '整体外观' : part ? launcherAreas[part] : '控件样式'}
      </h2>
      <div className="studio-tabs" role="tablist" aria-label="样式工具">
        {tools.map(id => {
          const { label, icon: Icon } = toolMeta[id];
          return <button key={id} type="button" role="tab" aria-selected={active === id} onClick={() => setTool(id)} data-tool="command">
            <Icon size={14} aria-hidden="true" />{label}
            {id === 'photo' && (whole ? whole.background.kind !== 'none' : !!photo) && <i className="studio-tab-dot" aria-label="已设置" />}
          </button>;
        })}
      </div>
      <div className="studio-body" role="tabpanel" aria-label={toolMeta[active].label}>
        {whole ? <StyleStudioTools tool={active} config={whole} theme={theme} onChange={next => commit('whole', s => ({ ...s, whole: next }))} /> : <>
          {active === 'color' && <>
            {part && <LookControls prefs={preview} area={part} change={patch => changeLook('preset', current => ({ ...current, ...patch }))}/>}
            <div className="tool-chips" role="radiogroup" aria-label="调色对象" data-tool="command">
              {(Object.keys(colorFields) as Array<keyof typeof colorFields>).map(k =>
                <button key={k} type="button" role="radio" aria-checked={colorKey === k} onClick={() => setColorKey(k)} data-tool="command">
                  <i style={{ background: values[k] || colors[k] || 'transparent' }} />{colorFields[k]}
                </button>)}
            </div>
            <ColorPad label={colorFields[colorKey]} value={values[colorKey] || colors[colorKey] || '#000000'}
              onChange={hex => update({ ...values, [colorKey]: hex })} />
          </>}
          {active === 'size' && <>
            {target && <SizePad width={Math.round(px(values.width) ?? (layout.width || frame.width))}
              height={Math.round(px(values.height) ?? (layout.height || frame.height))} min={controlSize.min} max={controlSize.max}
              onResize={(w, h) => update({ ...values, width: w + 'px', height: h + 'px' })} />}
            <div className="drag-grid">
              {target && <>
                <DragField label="宽度" name="宽度 (px)" min={controlSize.min} max={controlSize.max} placeholder={layout.width || '自动'}
                  value={px(values.width)} onChange={v => setPixels('width', v)} />
                <DragField label="高度" name="高度 (px)" min={controlSize.min} max={controlSize.max} placeholder={layout.height || '自动'}
                  value={px(values.height)} onChange={v => setPixels('height', v)} />
              </>}
              {part === 'ball' && <DragField label="直径" name="直径 (px)" min={ballDiameter.min} max={ballDiameter.max}
                placeholder={ballDiameter.default} value={px(values.diameter)} onChange={v => setPixels('diameter', v)} />}
              {!!limits.radius && <DragField label="圆角" min={0} max={limits.radius}
                placeholder={parseFloat(frame.radius) || 0} value={px(values['border-radius'])} onChange={v => setPixels('border-radius', v)} />}
              <DragField label="字号" min={10} max={limits.font} placeholder={target && layout.font ? layout.font : undefined}
                value={px(values['font-size'])} onChange={v => setPixels('font-size', v)} />
            </div>
            {part && <small>{part === 'ball' ? '直径 ' + ballDiameter.min + '–' + ballDiameter.max + ' px · ' : ''}字号 10–{limits.font} px{limits.radius ? ' · 圆角 0–' + limits.radius + ' px' : ''}</small>}
          </>}
          {active === 'move' && <>
            {target && (layout.movable
              ? <Joystick label="移动控件位置" x={shiftX} y={shiftY} rangeX={controlShift} rangeY={controlShift} onMove={shift} />
              : <small>这个控件由布局自动定位，不能再移动，可调整内容对齐。</small>)}
            <div className="look-line studio-align">
              <span>{part ? '球体对齐' : '内容对齐'}</span>
              <div className="look-shapes" role="group" aria-label={part ? '球体对齐' : '内容对齐'}>
                {(Object.keys(alignments) as Array<keyof typeof alignments>).map(id =>
                  <button key={id} type="button" aria-pressed={aligned === id} onClick={() => alignContent(id)} data-tool="command">{alignments[id]}</button>)}
              </div>
            </div>
          </>}
          {active === 'photo' && <>
            <ControlPhotoEditor photo={photo} change={updatePhoto} frame={ratio} radius={round} loading={setLoading}/>
            {loading && <small role="status">正在处理图片…</small>}
          </>}
        </>}
      </div>
      {(issue || error) && <small role="alert">{issue || error}</small>}
      <small className="studio-note">{pick || standalone ? '点其他控件可继续修改，' : ''}全部改动点「保存样式」后生效。</small>
      <footer>
        <button type="button" disabled={!canReset} onClick={reset} data-tool="command">{part ? '跟随上级' : '恢复默认'}</button>
        <button type="button" disabled={busy} onClick={close} title="放弃本次未保存的全部改动 (Esc)" data-tool="command">取消</button>
        <button type="button" className="btn btn-primary" disabled={busy || loading || !!issue} onClick={saveAll} data-tool="command">保存样式</button>
      </footer>
    </div>}
  </>;
}
