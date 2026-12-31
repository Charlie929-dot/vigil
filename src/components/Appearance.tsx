import { ChevronDown } from 'lucide-react';
import { freshTimer } from '../engine/focusTimer';
import { launcherAreas } from '../engine/themeOptions';
import { LauncherPanel, MiniDial, surfaceLook } from './LauncherPanel';
import { ThemeStudio } from './ThemeStudio';
import { StyleStudioPanel } from './StyleStudioPanel';
import { areas, palettes, shapes, key, presetKey, validate, launcherLook, resolvedLook, type Area, type Look, type Prefs } from '../engine/themePresets';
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
  serializeStyleStudioConfig,
  validateStrictStyleStudioConfig,
  type StyleStudioConfig,
} from '../engine/styleStudio';
import { ThemePresets } from './ThemePresets';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
  launch: (mode: 'css' | 'pick') => void;
  prefs: Prefs;
  save: (prefs: Prefs) => void;
  studio: StyleStudioConfig;
  saveStudio: (next: StyleStudioConfig) => void;
  resetStudio: () => void;
}>({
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
  const [prefs, setPrefs] = useState(read);
  const [studio, setStudio] = useState<StyleStudioConfig>(loadStyleStudioConfig);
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

  const [mode, launch] = useState<'css' | 'pick' | null>(null);
  useLayoutEffect(() => {
    if (!mode) return;
    const timer = window.setTimeout(() => launch(null), 0);
    return () => window.clearTimeout(timer);
  }, [mode]);

  return <Looks.Provider value={{ prefs, save, launch, studio, saveStudio, resetStudio }}>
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
    <ThemeStudio css={prefs.css ?? ''} launch={mode} save={css => save({ ...prefs, css })} />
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
  const { prefs } = useContext(Looks);
  return useMemo(() => launcherLook(prefs), [prefs]);
}

export function useLook(area?: string | null) {
  const { prefs } = useContext(Looks);
  const look = area ? prefs[area as Area] : undefined;
  return { 'data-palette': look?.palette, 'data-shape': look?.shape };
}

function LauncherPreview({ prefs, area, select }: { prefs: Prefs; area: Area; select: (area: Area) => void }) {
  const sample = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    sample.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const look = launcherLook(prefs);
  const timer = freshTimer('focus');
  const attrs = (part: 'ball' | 'panel') => {
    const style = surfaceLook(look, part);
    return { 'data-palette': style['data-palette'] ?? 'jade', 'data-shape': style['data-shape'] ?? 'normal' };
  };
  return <div ref={sample} className="launcher-preview" data-selected={area}>
    <small>点选小球、面板、表盘或计时按钮来调整样式。预览不会启动计时。</small>
    <div className="launcher-samples">
      <button type="button" className="ball-sample" aria-label="编辑小悬浮球" {...attrs('ball')}
        onClick={() => select('ball')} data-tool="command">
        <span className="desktop-launcher timing"><MiniDial timer={timer} seconds={812} compact /></span>
        <span className="desktop-launcher-tag">已暂停 <ChevronDown size={11} /></span>
      </button>
      <div {...attrs('panel')} className="panel-sample" onClickCapture={event => {
        event.preventDefault();
        event.stopPropagation();
        const target = event.target as Element;
        select(target.closest('.quick-action') ? 'panelButton' : target.closest('.mini-dial') ? 'panelDial' : 'panel');
      }}>
        <LauncherPanel state={{
          ...look, timer, status: '守护中', tone: 'normal', modal: true,
          focus: 25, tasks: 4, remaining: null, local: true, night: false,
        }}
          seconds={timer.seconds} send={() => {}} />
      </div>
    </div>
  </div>;
}

export function AppearanceEditor({ close, theme, onTheme }: { close: () => void; theme: 'day' | 'night'; onTheme: (mode: 'day' | 'night') => void }) {
  const { prefs, save, launch, studio, saveStudio, resetStudio } = useContext(Looks);
  const [pending, preview] = useState<{ prefs: Prefs; mode: 'day' | 'night'; styleStudio?: StyleStudioConfig }>();
  const [message, notify] = useState('');
  function download() {
    const styleStudio = JSON.parse(serializeStyleStudioConfig(studio, { stripImageData: true }));
    const json = JSON.stringify({ format: 'vigil-theme', version: 1, mode: theme, prefs, styleStudio }, null, 2);
    if (inTour) { notify('演示中不下载文件。'); return; }
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    link.href = url;
    link.download = 'vigil-theme.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function load(file: File) {
    preview(undefined); notify('');
    try {
      if (file.size > 131072) throw Error();
      const data = JSON.parse(await file.text());
      if (data.format !== 'vigil-theme' || data.version !== 1 || !['day', 'night'].includes(data.mode)) throw Error();
      const importedStudio = data.styleStudio !== undefined ? validateStrictStyleStudioConfig(data.styleStudio) : undefined;
      preview({ prefs: validate(data.prefs), mode: data.mode, styleStudio: importedStudio });
    } catch { notify('导入失败，请选择有效的 VIGIL 主题 JSON（最多 128 KB），并检查 CSS 与样式配置。'); }
  }
  const [area, setArea] = useState<Area>('all');
  const [error, setError] = useState(false);
  const local = prefs[area];
  const [pickTarget, setPickTarget] = useState(false);
  const [confirmGlobal, setConfirmGlobal] = useState<Prefs>();
  const { palette = 'jade', shape = 'normal' } = resolvedLook(prefs, area);
  const overrides = Object.keys(prefs).filter(k => k !== 'all' && k !== 'css').length;
  const studioCustomized = isStyleStudioCustomized(studio);
  const launcher = area === 'orbit' || Object.hasOwn(launcherAreas, area);
  function selectArea(next: Area) {
    setPickTarget(false);
    setConfirmGlobal(undefined);
    setArea(next);
  }
  function change(patch?: Look) {
    const next = { ...prefs };
    if (!patch) delete next[area];
    else next[area] = { ...local, ...patch };
    try { save(next); setError(false); }
    catch { setError(true); }
  }
  function handleSaveStudio(next: StyleStudioConfig) {
    try {
      saveStudio(next);
      setError(false);
    } catch {
      setError(true);
    }
  }
  return <section className="look-editor" aria-label="主题与分区样式">
    <div className="look-line">
      <strong>主题与分区样式</strong>
      <select aria-label="修改区域" value={area} onChange={event => selectArea(event.target.value as Area)} data-tool="settings">
        {Object.entries(areas).map(([id, name]) =>
          <option key={id} value={id} data-tool="command">{name}{id !== 'all' && prefs[id as Area] ? ' · 已单设' : ''}</option>)}
      </select>
    </div>
    <div className="look-line look-shortcuts">
      <button type="button" aria-pressed={launcher} onClick={() => selectArea(launcher ? 'all' : 'panel')} data-tool="command">
        {launcher ? '返回全局主题' : '小悬浮球与快捷面板'}
      </button>
      <button type="button" disabled={!overrides && !prefs.css && !studioCustomized} onClick={() => setConfirmGlobal(prefs)} data-tool="command">统一为全局主题</button>
    </div>
    {confirmGlobal === prefs && <div className="theme-import" role="group" aria-label="确认统一主题">
      <p>将移除 {overrides} 个区域的单设{prefs.css ? '、自定义 CSS' : ''}{studioCustomized ? '与样式工作台调整' : ''}，保留全局配色、圆角、主题预设和专注背景。此操作无法撤销。</p>
      <button type="button" onClick={() => setConfirmGlobal(undefined)} data-tool="command">取消</button>
      <button type="button" onClick={() => {
        try {
          save(prefs.all ? { all: prefs.all } : {});
          resetStudio();
          selectArea('all'); setError(false); preview(undefined); notify('已统一为全局主题');
        } catch { setError(true); }
      }} data-tool="command">确认统一</button>
    </div>}
    <div className="look-options">
      {(Object.keys(palettes) as Array<keyof typeof palettes>).map(id =>
        <button type="button" key={id} data-palette={id} aria-pressed={id === palette}
          onClick={() => change({ palette: id })} data-tool="command"><i />{palettes[id]}</button>)}
    </div>
    <div className="look-line">
      <span>圆角</span>
      {area === 'panelDial' ? <small>表盘保持圆形</small> : <div className="look-shapes">
        {(Object.keys(shapes) as Array<keyof typeof shapes>).map(id =>
          <button type="button" key={id} aria-pressed={id === shape}
            onClick={() => change({ shape: id })} data-tool="command">{shapes[id]}</button>)}
      </div>}
    </div>
    <div className="look-line">
      <small>{area === 'all' ? (overrides ? `${overrides} 个区域保留单独样式` : '所有区域跟随全局')
        : local ? `${areas[area]}已单独设置` : '跟随上级 · ' + palettes[palette]}</small>
      <button type="button" disabled={!local} onClick={() => change()} data-tool="command">{area === 'all' ? '恢复默认' : '取消单设'}</button>
    </div>
    {launcher && <LauncherPreview prefs={prefs} area={area} select={selectArea} />}
    <StyleStudioPanel config={studio} theme={theme} onChange={handleSaveStudio} onReset={resetStudio} />
    <ThemePresets prefs={prefs} mode={theme} apply={(next, mode) => {
      save(next); onTheme(mode); preview(undefined); notify(''); setError(false);
    }} />
    {prefs.css && <small>自定义 CSS 已设置，可能覆盖主题颜色。</small>}
    <div className="theme-actions">
      <button type="button" aria-expanded={pickTarget} onClick={() => setPickTarget(!pickTarget)} data-tool="command">点选控件</button>
      <button type="button" onClick={() => launch('css')} data-tool="command">自定义 CSS</button>
      <label>导入主题<input type="file" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (file) void load(file);
      }} data-tool="protected" /></label>
      <button type="button" onClick={download} data-tool="command">导出主题</button>
    </div>
    {pickTarget && <div className="look-line" role="group" aria-label="点选范围">
      <button type="button" onClick={() => { close(); launch('pick'); }} data-tool="command">点选主界面控件</button>
      <button type="button" onClick={() => selectArea('panel')} data-tool="command">点选悬浮球与面板</button>
    </div>}
    <small>Alt + Shift 点击控件，Alt + Shift + R 暂停或恢复 CSS。主题文件包含日夜模式、配色、圆角、样式工作台参数和 CSS，不含本地背景图片。</small>
    {message && <small role="status">{message}</small>}
    {pending && <div className="theme-import" data-palette={pending.prefs.all?.palette || 'jade'}>
      <strong>{pending.mode === 'night' ? '夜间' : '日间'} · {palettes[pending.prefs.all?.palette || 'jade']} · {shapes[pending.prefs.all?.shape || 'normal']}</strong>
      <p>将替换现有主题、分区样式{pending.styleStudio ? '、样式工作台参数' : ''}和 CSS。请仅使用可信文件。</p>
      {pending.prefs.css && <pre>{pending.prefs.css}</pre>}
      <button onClick={() => preview(undefined)} data-tool="command">取消导入</button>
      <button onClick={() => {
        try {
          save(pending.prefs);
          if (pending.styleStudio) saveStudio(pending.styleStudio);
          onTheme(pending.mode); preview(undefined); notify('主题已应用');
        }
        catch { setError(true); }
      }} data-tool="command">应用主题</button>
    </div>}
    {error && <span role="alert">无法保存，请检查本机存储权限或空间。</span>}
  </section>;
}
