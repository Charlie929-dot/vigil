import { useEffect, useRef, useState } from 'react';
import { loadChoice, saveChoice } from '../engine/focusMedia';
import { inTour, preferences } from '../engine/tourFrame';
import { serializeStyleStudioConfig, type StyleStudioConfig } from '../engine/styleStudio';
import {
  applySkin, captureSkin, parsePresets, presetKey, presetLimit, readPresets,
  type Prefs, type Preset,
} from '../engine/themePresets';

type Options = {
  prefs: Prefs;
  mode: Preset['mode'];
  studio: StyleStudioConfig;
  apply: (prefs: Prefs, mode: Preset['mode'], studio?: StyleStudioConfig) => void;
};

/** Named local theme styles: day/night mode, area looks, CSS, window-wide tools and focus background. */
export function useSavedStyles({ prefs, mode, studio, apply }: Options) {
  const [list, setList] = useState(readPresets);
  const [removing, confirmRemove] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const [message, notify] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (inTour) return;
    function sync(event: StorageEvent) {
      if (!event.key || event.key === presetKey) {
        setList(readPresets()); confirmRemove(''); notify('');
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

  async function run(action: 'add' | 'switch' | 'delete', preset?: Preset, title = '') {
    if (busy || !list) return false;
    report(''); notify(''); confirmRemove('');
    if (action === 'add' && list.some(item => item.name === title)) {
      report('已有同名样式，请换个名称。'); return false;
    }
    setBusy(true);
    try {
      const current = action === 'delete' ? undefined : await loadChoice();
      if (!mounted.current) return false;
      const latest = readPresets();
      if (JSON.stringify(latest) !== JSON.stringify(list)) {
        setList(latest); report('样式列表已变化，请重新选择。'); return false;
      }
      if (action === 'delete' && preset) {
        write(list.filter(item => item !== preset));
        notify(`已删除「${preset.name}」，当前外观保持不变。`);
      } else if (action === 'add' && current) {
        const entry = { name: title, prefs, mode, skin: captureSkin(current) };
        try { write([...list, { ...entry, studio }]); notify(`已保存「${title}」。`); }
        catch {
          write([...list, { ...entry, studio: JSON.parse(serializeStyleStudioConfig(studio, { stripImageData: true })) }]);
          notify(`已保存「${title}」，窗口背景图片较大，未随样式保存。`);
        }
      } else if (preset && current) {
        const next = applySkin(current, preset.skin);
        apply(preset.prefs, preset.mode, preset.studio);
        if (next) {
          try { await saveChoice(next); }
          catch {
            if (mounted.current) apply(prefs, mode, studio);
            throw Error();
          }
        }
        if (mounted.current) notify(`已切换到「${preset.name}」。` + (next ? '' : '原背景已移除，保留当前背景。'));
      }
      return true;
    } catch {
      if (mounted.current) report('操作失败，请检查本机存储空间和权限后重试。');
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    list, busy, error, message, removing, limit: presetLimit,
    full: list?.length === presetLimit,
    add: (title: string) => run('add', undefined, title.trim()),
    switchTo: (preset: Preset) => void run('switch', preset),
    remove: (preset: Preset) => void run('delete', preset),
    askRemove: (name: string) => { confirmRemove(name); notify(''); report(''); },
    clearFeedback: () => { report(''); notify(''); },
  };
}
