import { ThemeStudio } from './ThemeStudio';
import { compileTheme } from '../engine/themeCss';
import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { inTour, preferences } from '../engine/tourFrame';
import './appearance.css';

const areas = {
  all: '整个应用', orbit: '悬浮球与工具栏', today: '今日专注', goals: '目标列表',
  rules: '守护规则', guardian: '申请记录', review: '专注回顾', settings: '偏好设置', search: '快捷搜索',
};
const palettes = { jade: '松青', slate: '雾蓝', clay: '陶土', plum: '灰紫' };
const shapes = { normal: '标准', square: '小圆角', round: '大圆角' };
type Area = keyof typeof areas;
type Look = { palette?: keyof typeof palettes; shape?: keyof typeof shapes };
type Prefs = Partial<Record<Area, Look>> & { css?: string };
const key = 'vigil.appearance.v1';

function validate(parsed: Prefs): Prefs {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(k => k !== 'css' && !Object.hasOwn(areas,k))) throw Error('主题区域无效');
    compileTheme(parsed.css ?? '');
    const next: Prefs = { css: parsed.css ?? '' };
    for (const area of Object.keys(areas) as Area[]) {
      const entry = parsed?.[area];
      if (entry === undefined) continue;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some(k => !['palette','shape'].includes(k)) ||
        (entry.palette !== undefined && (typeof entry.palette !== 'string' || !Object.hasOwn(palettes,entry.palette))) ||
        (entry.shape !== undefined && (typeof entry.shape !== 'string' || !Object.hasOwn(shapes,entry.shape)))) throw Error('主题配色或圆角无效');
      next[area] = {
        palette: entry.palette,
        shape: entry.shape,
      };
    }
    return next;
}
function read(): Prefs {
  try { return validate(JSON.parse(preferences.getItem(key) || '{}')); }
  catch { return {}; }
}

const Looks = createContext<{ launch: (mode: 'css'|'pick') => void; prefs: Prefs; save: (prefs: Prefs) => void }>({ launch: () => {}, prefs: {}, save: () => {} });

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState(read);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = prefs.all?.palette ?? 'jade';
    root.dataset.shape = prefs.all?.shape ?? 'normal';
    const sync = (e: StorageEvent) => { if (e.key === key || !e.key) setPrefs(read()); };
    if (!inTour) window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      delete root.dataset.palette;
      delete root.dataset.shape;
    };
  }, [prefs.all]);
  const save = useCallback((next: Prefs) => {
    preferences.setItem(key, JSON.stringify(next));
    setPrefs(next);
  }, []);
  const [mode, launch] = useState<'css'|'pick'|null>(null);
  useLayoutEffect(() => {
    if (!mode) return;
    const timer = window.setTimeout(() => launch(null), 0);
    return () => window.clearTimeout(timer);
  }, [mode]);
  return <Looks.Provider value={{ prefs, save, launch }}>{children}
    <ThemeStudio css={prefs.css ?? ''} launch={mode} save={css => save({...prefs,css})} />
  </Looks.Provider>;
}

export function useResetAppearance() {
  const { save } = useContext(Looks);
  return useCallback(() => save({}), [save]);
}

export function useLook(area?: string | null) {
  const { prefs } = useContext(Looks);
  const look = area ? prefs[area as Area] : undefined;
  return { 'data-palette': look?.palette, 'data-shape': look?.shape };
}

export function AppearanceEditor({ close, theme, onTheme }: { close: () => void; theme: string; onTheme: (mode: 'day'|'night') => void }) {
  const { prefs, save, launch } = useContext(Looks);
  const [pending, preview] = useState<{prefs: Prefs; mode: 'day'|'night'}>();
  const [message, notify] = useState('');
  function download() {
    const json = JSON.stringify({ format: 'vigil-theme', version: 1, mode: theme, prefs }, null, 2);
    if (inTour) { notify('演示中不下载文件。'); return; }
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([json], {type:'application/json'}));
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
      if (data.format !== 'vigil-theme' || data.version !== 1 || !['day','night'].includes(data.mode)) throw Error();
      preview({ prefs: validate(data.prefs), mode: data.mode });
    } catch { notify('导入失败，请选择有效的 VIGIL 主题 JSON（最多 128 KB），并检查 CSS。'); }
  }
  const [area, setArea] = useState<Area>('all');
  const [error, setError] = useState(false);
  const local = prefs[area];
  const parent = area === 'goals' ? prefs.today : undefined;
  const palette = local?.palette ?? parent?.palette ?? prefs.all?.palette ?? 'jade';
  const shape = local?.shape ?? parent?.shape ?? prefs.all?.shape ?? 'normal';
  const overrides = Object.keys(prefs).filter(k => k !== 'all' && k !== 'css').length;
  function change(patch?: Look) {
    const next = { ...prefs };
    if (!patch) delete next[area];
    else next[area] = { ...local, ...patch };
    try { save(next); setError(false); }
    catch { setError(true); }
  }
  return <section className="look-editor" aria-label="主题与分区样式">
    <div className="look-line">
      <strong>主题与分区样式</strong>
      <select aria-label="修改区域" value={area} onChange={event => setArea(event.target.value as Area)}>
        {Object.entries(areas).map(([id, name]) =>
          <option key={id} value={id}>{name}{id !== 'all' && prefs[id as Area] ? ' · 已单设' : ''}</option>)}
      </select>
    </div>
    <div className="look-options">
      {(Object.keys(palettes) as Array<keyof typeof palettes>).map(id =>
        <button type="button" key={id} data-palette={id} aria-pressed={id === palette}
          onClick={() => change({ palette: id })}><i />{palettes[id]}</button>)}
    </div>
    <div className="look-line">
      <span>卡片与按钮</span>
      <div className="look-shapes">
        {(Object.keys(shapes) as Array<keyof typeof shapes>).map(id =>
          <button type="button" key={id} aria-pressed={id === shape}
            onClick={() => change({ shape: id })}>{shapes[id]}</button>)}
      </div>
    </div>
    <div className="look-line">
      <small>{area === 'all' ? (overrides ? `${overrides} 个区域保留单独样式` : '所有区域跟随全局')
        : local ? `${areas[area]}已单独设置` : '当前跟随上级样式'}</small>
      <button type="button" disabled={!local} onClick={() => change()}>{area === 'all' ? '恢复默认' : '取消单设'}</button>
    </div>
    <div className="theme-actions">
      <button type="button" onClick={() => { close(); launch('pick'); }}>点选控件</button>
      <button type="button" onClick={() => launch('css')}>自定义 CSS</button>
      <label>导入主题<input type="file" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (file) void load(file);
      }} /></label>
      <button type="button" onClick={download}>导出主题</button>
    </div>
    <small>Alt + Shift 点击控件，Alt + Shift + R 暂停或恢复 CSS。主题文件包含日夜模式、配色、圆角和 CSS，不含背景媒体。</small>
    {message && <small role="status">{message}</small>}
    {pending && <div className="theme-import" data-palette={pending.prefs.all?.palette || 'jade'}>
      <strong>{pending.mode === 'night' ? '夜间' : '日间'} · {palettes[pending.prefs.all?.palette || 'jade']} · {shapes[pending.prefs.all?.shape || 'normal']}</strong>
      <p>将替换现有主题、分区样式和 CSS。请仅使用可信文件。</p>
      {pending.prefs.css && <pre>{pending.prefs.css}</pre>}
      <button onClick={() => preview(undefined)}>取消导入</button>
      <button onClick={() => {
        try { save(pending.prefs); onTheme(pending.mode); preview(undefined); notify('主题已应用'); }
        catch { setError(true); }
      }}>应用主题</button>
    </div>}
    {error && <span role="alert">无法保存，请检查本机存储权限。</span>}
  </section>;
}
