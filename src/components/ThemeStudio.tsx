import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { compileTheme, controlSelector, cssLimit } from '../engine/themeCss';
import { showDialog, closeDialog } from './dialogLifecycle';
import './themeStudio.css';

export function ThemeStudio({ css, save, launch }: {
  css: string; save: (css: string) => void; launch: 'pick' | 'css' | null;
}) {
  const [pick, picking] = useState(false);
  const [draft, edit] = useState<string | null>(null);
  const [left, dockLeft] = useState(false);
  const [paused, pause] = useState(false);
  const [target, select] = useState('');
  const [fields, change] = useState<Record<string,string>>({});
  const [colors, setColors] = useState<Record<string, string>>({});
  const [error, report] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const open = draft !== null;
  const extra = Object.entries(fields).map(([k,v]) => k + ': ' + v + ';').join(' ');
  const text = (draft ?? css) + (extra ? '\n' + target + ' { ' + extra + ' }' : '');
  let compiled = '', issue = '';
  try { compiled = compileTheme(text); }
  catch (e) { issue = (e as Error).message; compiled = compileTheme(css); }

  useEffect(() => {
    if (launch === 'pick') picking(true);
    if (launch === 'css') { dockLeft(false); edit(css); }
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
      if (!(pick || (e.altKey && e.shiftKey)) || !(e.target instanceof Element) || e.target.closest('.theme-tools')) return;
      if (pick && (e.ctrlKey || e.target.closest('[data-theme-navigate]'))) {
        clear();
        if (e.type === 'click' && e.target.closest('[data-theme-navigate]')) picking(false);
        return;
      }
      const el = e.target.closest('button,input,select,textarea,a,summary,[role=button]') ?? e.target;
      if (!el.closest('.vigil-shell,.zen-backdrop,.finder,.drawer-panel,.modal-card') || el.closest('.look-editor,.emergency-modal')) return;
      if (e.type === 'pointermove') {
        clear(); highlighted = el; el.setAttribute('data-inspecting',''); return;
      }
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.type !== 'click') return;
      clear(); picking(false); change({}); report('');
      dockLeft(el.getBoundingClientRect().left > window.innerWidth / 2);
      const computed = getComputedStyle(el);
      const canvas = document.createElement('canvas').getContext('2d');
      if (canvas) setColors(Object.fromEntries(['color', 'background-color', 'border-top-color'].map(prop => {
        canvas.fillStyle = computed.getPropertyValue(prop);
        canvas.fillRect(0, 0, 1, 1);
        const rgb = canvas.getImageData(0, 0, 1, 1).data.slice(0, 3);
        canvas.clearRect(0, 0, 1, 1);
        return [prop.replace('border-top', 'border'), '#' + Array.from(rgb, c => c.toString(16).padStart(2, '0')).join('')];
      })));
      select(controlSelector(el)); edit(css);
    }
    function key(e: KeyboardEvent) {
      if (e.altKey && e.shiftKey && e.code === 'KeyR') {
        e.preventDefault(); e.stopImmediatePropagation(); pause(prev => !prev); return;
      }
      if (pick && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); picking(false); }
      if (e.altKey && e.shiftKey && e.code === 'KeyS') { e.preventDefault(); picking(!pick); }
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
  }, [pick, open, css]);
  function setPixels(prop: string, value: string) {
    const next = { ...fields };
    if (value) next[prop] = value + 'px';
    else delete next[prop];
    change(next);
  }
  function close() { edit(null); select(''); change({}); report(''); }
  return <>
    <style>{paused && !open ? '' : compiled}</style>
    {paused && !open && !pick && <button className="theme-tools pick-hint" onClick={() => pause(false)} data-tool="command">CSS 已暂停 · 恢复</button>}
    {pick && <button className="theme-tools pick-hint" onClick={() => picking(false)} data-tool="command">点选控件 · 按住 Ctrl 正常操作 · Esc 退出</button>}
    {open && <dialog className="theme-tools theme-studio" aria-label="自定义 CSS" ref={dialog} data-left={left && !!target || undefined}
      onCancel={close} onKeyDown={e => e.stopPropagation()}>
      <h2>{target ? '控件样式' : '自定义 CSS'}</h2>
      {target && <>
        <code>{target}</code>
        <div className="theme-fields">
          {Object.entries({color:'文字', 'background-color':'背景', 'border-color':'边框'}).map(([k,label]) =>
            <label key={k}>{label}<input type="color" value={fields[k] || colors[k] || '#000000'}
              onChange={e => change({...fields,[k]:e.target.value})} data-tool="settings" /></label>)}
          <label>圆角<input type="number" min="0" max="99" placeholder="px" onChange={e => setPixels('border-radius', e.target.value)} data-tool="settings" /></label>
          <label>字号<input type="number" min="10" max="99" placeholder="px" onChange={e => setPixels('font-size', e.target.value)} data-tool="settings" /></label>
        </div>
        {extra && <button onClick={() => { edit(text); change({}); }} data-tool="command">写入下方 CSS</button>}
      </>}
      <label>自定义 CSS<textarea spellCheck={false} maxLength={cssLimit} value={draft}
        placeholder=".ag-primary-btn { background: #c2ddda; border-radius: 14px; }"
        onChange={e => edit(e.target.value)} data-tool="settings" /></label>
      <small>实时预览 · 支持颜色、背景、边框、圆角、字号、字重、间距与阴影。不能加载外部资源。</small>
      {(issue || error) && <small role="alert">{issue || error}</small>}
      <footer><button onClick={() => { edit(''); change({}); }} data-tool="command">清空样式</button>
        <button onClick={close} data-tool="command">取消</button>
        <button className="btn btn-primary" disabled={!!issue} onClick={() => {
          try { save(text); pause(false); close(); } catch { report('保存失败，请检查本机存储空间。'); }
        }} data-tool="command">保存样式</button></footer>
    </dialog>}
  </>;
}
