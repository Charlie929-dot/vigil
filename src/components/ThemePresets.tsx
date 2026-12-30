import { useEffect, useRef, useState } from 'react';
import { loadChoice, saveChoice } from '../engine/focusMedia';
import { inTour, preferences } from '../engine/tourFrame';
import {
  applySkin, captureSkin, palettes, parsePresets, presetKey, presetLimit, readPresets,
  type Prefs, type Preset,
} from '../engine/themePresets';

type Props = {
  prefs: Prefs;
  mode: Preset['mode'];
  apply: (prefs: Prefs, mode: Preset['mode']) => void;
};

export function ThemePresets({ prefs, mode, apply }: Props) {
  const [list, setList] = useState(readPresets);
  const [name, setName] = useState('');
  const [remove, confirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const [message, notify] = useState('');
  const root = useRef<HTMLFieldSetElement>(null);

  useEffect(() => {
    if (inTour) return;
    function sync(event: StorageEvent) {
      if (!event.key || event.key === presetKey) {
        setList(readPresets()); confirm(''); notify('');
      }
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  function write(next: Preset[]) {
    const checked = parsePresets(JSON.stringify(next));
    preferences.setItem(presetKey, JSON.stringify(checked));
    setList(checked);
  }

  async function run(action: 'add' | 'switch' | 'delete', preset?: Preset) {
    if (busy || !list) return;
    const title = name.trim();
    report(''); notify(''); confirm('');
    if (action === 'add' && list.some(item => item.name === title)) {
      report('已有同名预设，请换个名称。'); return;
    }
    setBusy(true);
    try {
      const current = action === 'delete' ? undefined : await loadChoice();
      if (!root.current) return;
      const latest = readPresets();
      if (JSON.stringify(latest) !== JSON.stringify(list)) {
        setList(latest); report('预设列表已变化，请重新选择。'); return;
      }
      if (action === 'delete' && preset) {
        write(list.filter(item => item !== preset));
        notify(`已删除「${preset.name}」，当前外观保持不变。`);
      } else if (action === 'add' && current) {
        write([...list, { name: title, prefs, mode, skin: captureSkin(current) }]);
        setName(''); notify(`已保存「${title}」。`);
      } else if (preset && current) {
        const next = applySkin(current, preset.skin);
        apply(preset.prefs, preset.mode);
        if (next) {
          try { await saveChoice(next); }
          catch {
            if (root.current) apply(prefs, mode);
            throw Error();
          }
        }
        if (root.current) notify(`已切换到「${preset.name}」。` + (next ? '' : '原背景已移除，保留当前背景。'));
      }
    } catch {
      if (root.current) report('操作失败，请检查本机存储空间和权限后重试。');
    } finally {
      if (root.current) setBusy(false);
    }
  }

  return <fieldset ref={root} className="theme-presets" disabled={busy || !list}>
    <legend>主题预设 {list && <small>{list.length}/{presetLimit}</small>}</legend>
    <small>保存当前日夜模式、全局与分区样式、CSS 和专注背景。切换前可先保存当前外观。</small>
    <div className="look-line">
      <input aria-label="预设名称" placeholder="预设名称" maxLength={32} value={name}
        onChange={e => { setName(e.target.value); report(''); notify(''); }}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (name.trim() && list && list.length < presetLimit) void run('add');
          }
        }} data-tool="settings" />
      <button type="button" disabled={!name.trim() || list?.length === presetLimit}
        onClick={() => void run('add')} data-tool="command">保存为预设</button>
    </div>
    {list?.length === presetLimit && <small>预设已满，删除一套后可继续添加。</small>}
    {!list && <span role="alert">无法读取主题预设，未覆盖本机数据。</span>}
    {error && <span role="alert">{error}</span>}
    {message && <small role="status">{message}</small>}
    {!!list?.length && <div className="preset-list">
      {list.map(item => {
        const palette = item.prefs.all?.palette ?? 'jade';
        return <div key={item.name} className="look-line">
          {remove === item.name ? <>
            <span>删除「{item.name}」？将保留背景文件。</span>
            <button type="button" onClick={() => confirm('')} data-tool="command">取消</button>
            <button type="button" onClick={() => void run('delete', item)} data-tool="command">确认删除</button>
          </> : <>
            <button type="button" className="preset-switch" aria-label={`切换到${item.name}`}
              data-palette={palette} onClick={() => void run('switch', item)} data-tool="command">
              <i /> <span>{item.name}</span>
              <small>{item.mode === 'night' ? '夜间' : '日间'} · {palettes[palette]}</small>
            </button>
            <button type="button" aria-label={`删除预设${item.name}`}
              onClick={() => { confirm(item.name); notify(''); report(''); }} data-tool="command">删除</button>
          </>}
        </div>;
      })}
    </div>}
  </fieldset>;
}
