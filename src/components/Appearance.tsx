import { type LauncherEdit, launcherAreas, type LauncherArea } from '../engine/themeOptions';
import { ThemeStudio } from './ThemeStudio';
import { palettes, shapes, withoutPhotos, key, presetKey, validate, launcherLook, type Area, type Prefs } from '../engine/themePresets';
import {
  DEFAULT_STYLE_STUDIO,
  STYLE_STUDIO_STORAGE_KEY,
  buildBackgroundStyle,
  isIsolatedStyleStudioEnv,
  isStyleStudioCustomized,
  loadStyleStudioConfig,
  pickReadableInk,
  resetStyleStudioConfig,
  saveStyleStudioConfig,
  validateStrictStyleStudioConfig,
  type StyleStudioConfig,
} from '../engine/styleStudio';
import { useSavedStyles } from './ThemePresets';
import { Moon, Pipette, Save, Sun, Upload, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { inTour, preferences } from '../engine/tourFrame';
import './appearance.css';

function read(): Prefs {
  try { return validate(JSON.parse(preferences.getItem(key) || '{}')); }
  catch { return {}; }
}

function readThemeMode(): 'day' | 'night' {
  if (typeof document === 'undefined') return 'day';
  return document.documentElement.dataset.theme === 'night' ? 'night' : 'day';
}

const Looks = createContext<{
  live?: LauncherEdit[];
  picking: boolean;
  launch: (mode: 'pick' | LauncherArea) => void;
  prefs: Prefs;
  save: (prefs: Prefs) => void;
  studio: StyleStudioConfig;
  saveStudio: (next: StyleStudioConfig) => void;
  resetStudio: () => void;
}>({
  picking: false,
  launch: () => {},
  prefs: {},
  save: () => {},
  studio: DEFAULT_STYLE_STUDIO,
  saveStudio: () => {},
  resetStudio: () => {},
});

const STUDIO_INLINE_PROPS = [
  '--accent',
  '--accent-ink',
  '--accent-hover',
  '--accent-soft',
  '--focus-ring',
  '--glass-border',
  '--surface',
  '--studio-surface-base',
  '--studio-surface-opacity',
  '--studio-glass-blur',
  '--studio-bg-blur',
  '--studio-scrim-opacity',
  '--studio-ui-scale',
  '--studio-orb-scale',
  '--studio-offset-x',
  '--studio-offset-y',
] as const;

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [live, setLive] = useState<LauncherEdit[]>();
  const [picking, setPicking] = useState(false);
  const [prefs, setPrefs] = useState(read);
  const [savedStudio, setStudio] = useState<StyleStudioConfig>(loadStyleStudioConfig);
  const [studioPreview, setStudioPreview] = useState<StyleStudioConfig>();
  const studio = studioPreview ?? savedStudio;
  const [themeMode, setThemeMode] = useState<'day' | 'night'>(readThemeMode);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    setThemeMode(readThemeMode());
    const observer = new MutationObserver(() => setThemeMode(readThemeMode()));
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = prefs.all?.palette ?? 'jade';
    root.dataset.shape = prefs.all?.shape ?? 'normal';
    const sync = (e: StorageEvent) => {
      if (e.key === key || !e.key) setPrefs(read());
      if (!isIsolatedStyleStudioEnv() && (e.key === STYLE_STUDIO_STORAGE_KEY || !e.key)) {
        setStudio(loadStyleStudioConfig());
      }
    };
    if (!inTour) window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      delete root.dataset.palette;
      delete root.dataset.shape;
    };
  }, [prefs.all]);

  const bgStyle = useMemo(() => buildBackgroundStyle(studio, themeMode), [studio, themeMode]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const clearStudioProps = () => {
      for (const prop of STUDIO_INLINE_PROPS) root.style.removeProperty(prop);
      delete root.dataset.studioBg;
      delete root.dataset.studioGlass;
      delete root.dataset.studioScale;
      delete root.dataset.studioOrb;
      delete root.dataset.studioOffset;
    };
    clearStudioProps();

    if (studio.accentColor) {
      root.style.setProperty('--accent', studio.accentColor);
      root.style.setProperty('--accent-ink', pickReadableInk(studio.accentColor));
      root.style.setProperty('--accent-hover', `color-mix(in srgb, ${studio.accentColor} 84%, light-dark(black, white))`);
      root.style.setProperty('--accent-soft', `color-mix(in srgb, ${studio.accentColor} 14%, transparent)`);
      root.style.setProperty('--focus-ring', `color-mix(in srgb, ${studio.accentColor} 34%, transparent)`);
      root.style.setProperty('--glass-border', `color-mix(in srgb, ${studio.accentColor} 22%, transparent)`);
    }
    if (studio.surfaceTint) {
      root.style.setProperty('--studio-surface-base', studio.surfaceTint);
      root.style.setProperty('--surface', studio.surfaceTint);
    }

    root.style.setProperty('--studio-surface-opacity', `${studio.surfaceOpacity}%`);
    root.style.setProperty('--studio-glass-blur', `${studio.glassBlur}px`);
    root.style.setProperty('--studio-bg-blur', `${studio.bgBlur}px`);
    root.style.setProperty('--studio-scrim-opacity', (studio.scrimOpacity / 100).toFixed(2));

    if (bgStyle.active) root.dataset.studioBg = 'on';
    const glassActive =
      bgStyle.active ||
      studio.surfaceOpacity !== DEFAULT_STYLE_STUDIO.surfaceOpacity ||
      studio.glassBlur !== DEFAULT_STYLE_STUDIO.glassBlur ||
      studio.surfaceTint !== null;
    if (glassActive) root.dataset.studioGlass = 'on';

    if (studio.uiScale !== DEFAULT_STYLE_STUDIO.uiScale) {
      root.dataset.studioScale = 'on';
      root.style.setProperty('--studio-ui-scale', (studio.uiScale / 100).toFixed(2));
    }
    if (studio.orbScale !== DEFAULT_STYLE_STUDIO.orbScale) {
      root.dataset.studioOrb = 'on';
      root.style.setProperty('--studio-orb-scale', (studio.orbScale / 100).toFixed(2));
    }
    if (studio.offsetX !== 0 || studio.offsetY !== 0) {
      root.dataset.studioOffset = 'on';
      root.style.setProperty('--studio-offset-x', `${studio.offsetX}px`);
      root.style.setProperty('--studio-offset-y', `${studio.offsetY}px`);
    }

    return clearStudioProps;
  }, [studio, bgStyle.active]);

  const save = useCallback((next: Prefs) => {
    preferences.setItem(key, JSON.stringify(next));
    setPrefs(next);
  }, []);

  const saveStudio = useCallback((next: StyleStudioConfig) => {
    const clean = saveStyleStudioConfig(next);
    setStudio(clean);
  }, []);

  const resetStudio = useCallback(() => {
    setStudio(resetStyleStudioConfig());
  }, []);

  useLayoutEffect(() => {
    if (!picking) return;
    return window.vigilDesktop?.onNavigate?.(async ({ saveLauncherLook: request }) => {
      const edits = request?.edits ?? (request ? [request] : []);
      if (!request || !edits.length || !edits.every(edit => Object.hasOwn(launcherAreas, edit?.area))) return;
      const confirm = window.vigilDesktop?.confirmLauncherLook;
      if (!confirm || !await confirm(request.id, 'claim').catch(() => false)) return;
      let ok = false;
      try {
        const next = validate(JSON.parse(preferences.getItem(key) || '{}'));
        for (const { area, look } of edits) {
          if (look) next[area] = look;
          else delete next[area];
        }
        save(validate(next));
        ok = true;
      } catch { /* Keep the draft and leave unreadable preferences untouched. */ }
      void confirm(request.id, ok).catch(() => {});
    });
  }, [picking, save]);
  const [mode, launch] = useState<'pick'|LauncherArea|null>(null);
  useLayoutEffect(() => {
    if (!mode) return;
    const timer = window.setTimeout(() => launch(null), 0);
    return () => window.clearTimeout(timer);
  }, [mode]);

  return <Looks.Provider value={{ prefs, save, launch, live, picking, studio: savedStudio, saveStudio, resetStudio }}>
    {bgStyle.active && (
      <div className="studio-backdrop" aria-hidden="true">
        <div
          className="studio-backdrop-layer"
          style={{
            backgroundImage: bgStyle.backgroundImage,
            backgroundSize: bgStyle.backgroundSize,
            backgroundRepeat: bgStyle.backgroundRepeat,
            backgroundPosition: bgStyle.backgroundPosition,
          }}
        />
        <div className="studio-backdrop-scrim" />
      </div>
    )}
    {children}
    <ThemeStudio onLive={setLive} onPicking={setPicking} prefs={prefs} launch={mode} save={save}
      studio={savedStudio} theme={themeMode} onStudioPreview={setStudioPreview} saveStudio={saveStudio} />
  </Looks.Provider>;
}

export function useResetAppearance() {
  const { save, resetStudio } = useContext(Looks);
  return useCallback(() => {
    preferences.removeItem(presetKey);
    resetStudio();
    save({});
  }, [save, resetStudio]);
}

export function useLauncherLook() {
  const { prefs, picking, live } = useContext(Looks);
  return useMemo(() => {
    const next = { ...prefs };
    for (const { area, look } of live ?? []) next[area] = look;
    return { ...launcherLook(next), picking };
  }, [prefs, picking, live]);
}

export function useLook(area?: string | null) {
  const { prefs } = useContext(Looks);
  const look = area ? prefs[area as Area] : undefined;
  return { 'data-palette': look?.palette, 'data-shape': look?.shape };
}

type PendingTheme = { prefs: Prefs; mode: 'day' | 'night'; styleStudio?: StyleStudioConfig };

export function AppearanceEditor({ close, theme, onTheme }: { close: () => void; theme: 'day' | 'night'; onTheme: (mode: 'day' | 'night') => void }) {
  const { prefs, save, launch, studio, saveStudio, resetStudio } = useContext(Looks);
  const [pending, preview] = useState<PendingTheme>();
  const [message, notify] = useState('');
  const [error, setError] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  function apply(next: Prefs, mode: 'day' | 'night', nextStudio?: StyleStudioConfig) {
    try {
      save(next);
      if (nextStudio) saveStudio(nextStudio);
      onTheme(mode); setError(false);
      return true;
    } catch { setError(true); return false; }
  }
  const saved = useSavedStyles({ prefs, mode: theme, studio, apply: (next, mode, nextStudio) => {
    apply(next, mode, nextStudio); preview(undefined); notify('');
  } });
  async function load(file: File) {
    preview(undefined); notify(''); setConfirmReset(false);
    try {
      if (file.size > 131072) throw Error();
      const data = JSON.parse(await file.text());
      if (data.format !== 'vigil-theme' || data.version !== 1 || !['day', 'night'].includes(data.mode)) throw Error();
      const importedStudio = data.styleStudio !== undefined ? validateStrictStyleStudioConfig(data.styleStudio) : undefined;
      preview({ prefs: withoutPhotos(validate(data.prefs)), mode: data.mode, styleStudio: importedStudio });
    } catch { notify('上传失败，请选择有效的 VIGIL 主题 JSON（最多 128 KB）。'); }
  }
  async function submitName(e: FormEvent) {
    e.preventDefault();
    if (!naming?.trim()) return;
    if (await saved.add(naming)) setNaming(null);
  }
  const palette = prefs.all?.palette ?? 'jade';
  const customized = isStyleStudioCustomized(studio) || Object.entries(prefs).some(([id, value]) =>
    id === 'photos' ? Object.keys(value ?? {}).length > 0 : !!value);
  return <section className="look-editor" aria-label="主题样式">
    <div className="look-line">
      <div className="theme-modes" role="group" aria-label="日夜模式">
        <button type="button" className={`pill-choice ${theme === 'day' ? 'active' : ''}`} aria-pressed={theme === 'day'}
          onClick={() => onTheme('day')} data-tool="command"><Sun size={14} />日间模式</button>
        <button type="button" className={`pill-choice ${theme === 'night' ? 'active' : ''}`} aria-pressed={theme === 'night'}
          onClick={() => onTheme('night')} data-tool="command"><Moon size={14} />夜间模式</button>
      </div>
      <button type="button" className="look-reset" disabled={!customized}
        onClick={() => { setConfirmReset(true); preview(undefined); }} data-tool="command">恢复默认</button>
    </div>
    {confirmReset && <div className="theme-import" role="group" aria-label="确认恢复默认">
      <p>将清除配色、控件自定义与控件图片、整体外观和 CSS，保留日夜模式、已保存的样式和专注背景。此操作无法撤销，可先保存为主题样式。</p>
      <button type="button" onClick={() => setConfirmReset(false)} data-tool="command">取消</button>
      <button type="button" onClick={() => {
        if (apply({}, theme)) { resetStudio(); notify('已恢复默认样式'); }
        setConfirmReset(false);
      }} data-tool="command">确认恢复</button>
    </div>}
    <div className="style-gallery" role="group" aria-label="样式">
      {(Object.keys(palettes) as Array<keyof typeof palettes>).map(id =>
        <button type="button" key={id} className="style-card" data-palette={id} aria-pressed={id === palette}
          onClick={() => { if (apply({ ...prefs, all: { ...prefs.all, palette: id } }, theme)) notify(''); }} data-tool="command">
          <i /><span>{palettes[id]}</span>
        </button>)}
      {saved.list?.map(item => {
        const tone = item.prefs.all?.palette ?? 'jade';
        return <div key={item.name} className="style-card is-saved" data-palette={tone}>
          {saved.removing === item.name ? <>
            <span className="style-card-confirm">删除「{item.name}」？</span>
            <button type="button" onClick={() => saved.askRemove('')} data-tool="command">保留</button>
            <button type="button" onClick={() => saved.remove(item)} data-tool="command">删除</button>
          </> : <>
            <button type="button" className="style-card-main" aria-label={`切换到${item.name}`} disabled={saved.busy}
              onClick={() => saved.switchTo(item)} data-tool="command">
              <i /><span>{item.name}</span><small>{item.mode === 'night' ? '夜间' : '日间'}</small>
            </button>
            <button type="button" className="style-card-x" aria-label={`删除样式${item.name}`} title="删除"
              onClick={() => saved.askRemove(item.name)} data-tool="command"><X size={12} /></button>
          </>}
        </div>;
      })}
    </div>
    <div className="theme-actions">
      <button type="button" className="btn btn-primary btn-sm" onClick={() => { close(); launch('pick'); }} data-tool="command">
        <Pipette size={14} />点选控件
      </button>
      <label className="btn btn-sm"><Upload size={14} />上传主题
        <input type="file" accept=".json,application/json" onChange={e => {
          const file = e.target.files?.[0]; e.target.value = ''; if (file) void load(file);
        }} data-tool="protected" />
      </label>
      <button type="button" className="btn btn-sm" disabled={!saved.list || saved.full} aria-expanded={naming !== null}
        onClick={() => { setNaming(naming === null ? '' : null); saved.clearFeedback(); }} data-tool="command">
        <Save size={14} />保存为主题样式
      </button>
    </div>
    {naming !== null && <form className="style-name-row" onSubmit={e => void submitName(e)}>
      <input aria-label="样式名称" placeholder="给当前外观起个名字" maxLength={32} autoFocus value={naming}
        onChange={e => { setNaming(e.target.value); saved.clearFeedback(); }} data-tool="settings" />
      <button type="submit" className="btn btn-primary btn-sm" disabled={!naming.trim() || saved.busy} data-tool="command">保存</button>
      <button type="button" className="btn btn-sm" onClick={() => setNaming(null)} data-tool="command">取消</button>
    </form>}
    <small>点「点选控件」后点击界面上的任意控件，会在它旁边打开可用的工具：调色、大小、位置和背景图；工具栏的「整体」用于主题色、缩放和窗口背景。</small>
    {saved.full && <small>已保存 {saved.limit} 套样式，删除一套后可继续保存。</small>}
    {!saved.list && <span role="alert">无法读取已保存的样式，未覆盖本机数据。</span>}
    {saved.error && <span role="alert">{saved.error}</span>}
    {saved.message && <small role="status">{saved.message}</small>}
    {message && <small role="status">{message}</small>}
    {pending && <div className="theme-import" data-palette={pending.prefs.all?.palette || 'jade'}>
      <strong>{pending.mode === 'night' ? '夜间' : '日间'} · {palettes[pending.prefs.all?.palette || 'jade']} · {shapes[pending.prefs.all?.shape || 'normal']}</strong>
      <p>将替换现有配色、控件样式与控件图片{pending.styleStudio ? '、整体外观' : ''}和 CSS。请仅使用可信文件。</p>
      {pending.prefs.css && <pre>{pending.prefs.css}</pre>}
      <button type="button" onClick={() => preview(undefined)} data-tool="command">取消</button>
      <button type="button" onClick={() => {
        if (apply(pending.prefs, pending.mode, pending.styleStudio)) { preview(undefined); notify('主题已应用'); }
      }} data-tool="command">应用主题</button>
    </div>}
    {error && <span role="alert">无法保存，请检查本机存储权限或空间。</span>}
  </section>;
}
