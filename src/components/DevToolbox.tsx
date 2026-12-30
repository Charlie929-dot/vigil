import { bindingFor } from './toolBindings';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { GripVertical, MousePointer2, Pipette, Droplets, SlidersHorizontal, Search, X } from 'lucide-react';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import { devSim } from '../engine/devDesktopSim';
import type { DesktopRuntimeStatus } from '../types';
import { closeDialog, showDialog } from './dialogLifecycle';
import { catalog, targets, type Injection } from './devInjections';
import type { AttachmentAPI } from '../goalAttachments';
import { goalControl } from './devGoalControls';
import { useInjectionTools } from './useInjectionTools';
import '../styles/devToolbox.css';

export function DevToolbox({ injections, isNight, attachments }: { attachments: AttachmentAPI; injections: Injection[]; isNight: boolean }) {
  const panel = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [json, setJson] = useState(false);
  const [draft, setDraft] = useState('{ "runtime": { "serverOnline": false } }');
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus | null>(null);
  const [summary, setSummary] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  const revision = useSyncExternalStore(devSim.subscribe, devSim.getRevision);
  const entries = [...catalog(runtime, isNight), ...injections];
  const optionsFor = (regions: Injection['target'][], target?: Element) => [
    ...(target ? regions.flatMap(region => goalControl(region, target, attachments)) : []),
    ...entries.filter(item => !item.editor && regions.includes(item.target)),
  ];
  const [choice, setChoice] = useState<{ regions: Injection['target'][]; target: Element; x: number; y: number }>();
  function unavailable(target: Element) {
    if (target.matches(':disabled, [aria-disabled=true], [readonly]')) return '控件不可编辑';
    const policy = bindingFor(target);
    if (policy?.inject === 'none') return policy.reason;
    return '当前状态不可注入';
  }
  const drag = useInjectionTools(open, (regions, point, target) => {
    if (busy) return;
    const options = actions(regions, target);
    if (!options.length) { setFeedback(unavailable(target)); return; }
    if (options.length === 1) void inject(options[0]);
    else if (options.length) {
      setChoice({ regions, target, ...point });
      show();
    }
  });
  const undo = useRef(new Map<string, () => unknown>());
  function actions(regions: Injection['target'][], target: Element): Injection[] {
    if (target.matches(':disabled, [aria-disabled=true], [readonly]')) return [];
    const policy = bindingFor(target);
    if (policy === undefined && target.hasAttribute('data-tool')) return [];
    if (target.matches('[data-tool="protected"], [data-tool="toolbox"], [data-tool="readonly"]')) return [];
    const all = optionsFor(regions, target);
    const active = all.filter(item => undo.current.has(item.key ?? item.label));
    return active.length ? active : all;
  }
  const epoch = useSyncExternalStore(devSim.subscribe, devSim.getResetEpoch);
  useEffect(() => { undo.current.clear(); }, [epoch]);
  const [host, setHost] = useState<Element>(document.body);
  useLayoutEffect(() => {
    // Native modal dialogs make all controls outside the top layer inert.
    function syncHost() {
      const modal = document.activeElement?.closest('dialog:modal') ??
        Array.from(document.querySelectorAll('dialog:modal')).at(-1);
      setHost(modal ?? document.body);
    }
    const observer = new MutationObserver(syncHost);
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    document.addEventListener('close', syncHost, true);
    document.addEventListener('focusin', syncHost, true);
    syncHost();
    return () => {
      observer.disconnect();
      document.removeEventListener('close', syncHost, true);
      document.removeEventListener('focusin', syncHost, true);
    };
  }, []);
  function show() {

    setFeedback('');
    setOpen(true);
  }

  function dismiss() {

    closeDialog(panel.current);
    setOpen(false);
    setChoice(undefined);
    setQuery('');
    setJson(false);
  }

  function itemsInGroup(group: string) {
    return entries.filter(entry => entry.group === group);
  }

  async function inject(item: Injection) {
    if (choice && (!choice.target.isConnected || !choice.target.matches(targets[item.target]))) {
      dismiss();
      setFeedback('界面已变化，请重新点选');
      return;
    }
    const key = item.key ?? item.label;
    const restore = undo.current.get(key);
    if (busy || (!restore && item.replace && !window.confirm('将替换' + item.replace + '中的数据，继续注入？'))) return;
    if (item.editor) dismiss();
    setBusy(true);
    try {
      const result = await (restore ?? item.run)();
      if (!alive.current) return;
      if (item.target === '场景') {
        undo.current.clear();
        setFeedback('');
        setSummary(typeof result === 'string' ? result : item.label);
      }
      if (item.group) {
        for (const other of itemsInGroup(item.group)) undo.current.delete(other.key ?? other.label);
      }
      if (restore) undo.current.delete(key);
      else if (typeof result === 'function') {
        if (undo.current.size >= 300) undo.current.delete(undo.current.keys().next().value!);
        undo.current.set(key, result as () => unknown);
      }
      if (restore) setFeedback('已吸取 · ' + item.label);
      if (alive.current && !item.editor) dismiss();
    } catch (err) {
      if (alive.current) setFeedback(err instanceof Error ? err.message : '注入失败');
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    const off = devDesktopBridge?.onCommand(command => {
      if (command.type === 'feedback') setFeedback(command.message);
    });
    return () => { alive.current = false; off?.(); };
  }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 3500);
    return () => clearTimeout(timer);
  }, [feedback]);
  useEffect(() => {
    let current = true;
    void devSim.currentRuntime().then(value => {
      if (current) setRuntime(value);
    }).catch(() => { if (current) setRuntime(null); });
    return () => { current = false; };
  }, [revision, open]);

  useLayoutEffect(() => {
    const el = panel.current;
    if (open) {
      showDialog(el, 'show');
      (el?.querySelector('input') ?? el?.querySelector<HTMLButtonElement>('.di-list button'))?.focus({ preventScroll: true });
    }
    return () => { closeDialog(el); };
  }, [open]);

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (!open && drag.mode && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        drag.setMode(undefined);
        return;
      }
      if (e.key !== 'F8' && !(open && e.key === 'Escape')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (open) dismiss();
      else { drag.setMode(undefined); show(); }
    }
    function outside(e: PointerEvent) {
      if (open && !panel.current?.contains(e.target as Node) && !button.current?.parentElement?.contains(e.target as Node)) dismiss();
    }
    window.addEventListener('keydown', shortcut, true);
    window.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('keydown', shortcut, true);
      window.removeEventListener('pointerdown', outside, true);
    };
  }, [open, drag.mode]);

  const available = !open ? [] : choice ? actions(choice.regions, choice.target) : entries;
  const dropOptions = drag.drop ? actions(drag.drop.matches, drag.drop.target) : [];
  const first = dropOptions[0];
  const dropTaking = !!first && dropOptions.length === 1 && (undo.current.has(first.key ?? first.label) || !!first.restoring);
  const dropHint = !first ? (drag.drop ? unavailable(drag.drop.target) : '') : dropOptions.length > 1 ? '选择效果' :
    dropTaking ? '吸取 · ' + first.label : first.label;
  const compact = choice && available.length <= 4;
  const items = available.filter(item =>
    (item.target + item.label + (item.detail ?? '')).toLowerCase().includes(query.trim().toLowerCase()));
  const panelLeft = drag.home.x + 56 + 324 > window.innerWidth ? drag.home.x - 332 : drag.home.x + 54;
  return <>
    {createPortal(<>
    <div className="di-tools" data-placed={drag.placed} role="toolbar" aria-label="开发工具" onMouseDown={e => e.preventDefault()}
      style={{ left: `clamp(0px, ${drag.home.x}px, 100% - 48px)`, top: `clamp(0px, ${drag.home.y}px, 100dvh - 168px)` }} data-tool="toolbox">
      <button {...drag.handle} className="di-grip" title="移动工具栏" aria-label="移动工具栏" data-tool="toolbox"><GripVertical size={14}/></button>
      <button aria-label="正常操作" title="正常操作 · 恢复普通点击 (Esc)" data-mode="normal" aria-pressed={!drag.mode}
        onClick={() => { dismiss(); drag.setMode(undefined); }} data-tool="toolbox"><MousePointer2 size={16}/><span>操作</span></button>
      <button aria-label="滴管" title="滴管 · 未注入时点击注入，已注入时再点吸取" data-mode="inject" aria-pressed={drag.mode === 'inject'}
        onClick={() => { dismiss(); drag.setMode(drag.mode === 'inject' ? undefined : 'inject'); }} data-tool="toolbox"><Pipette size={16}/><span>滴管</span></button>
      <span className="di-sep" aria-hidden="true" />
      <button ref={button} className="dev-wrench" aria-label="开发者工具箱" title="数据与状态面板 · 场景预设 / 系统事件 / JSON (F8)"
        aria-expanded={open} onClick={() => { drag.setMode(undefined); if (open) dismiss(); else show(); }} data-tool="toolbox"><SlidersHorizontal size={16}/><span>面板</span></button>
    </div>
    <dialog ref={panel} className="dev-toolbox" aria-label="开发者工具箱"
      data-choice={!!choice}
      style={choice ? {
        left: 'clamp(4px, ' + (choice.x + 10) + 'px, 100% - 330px)',
        top: 'clamp(4px, ' + (choice.y + 10) + 'px, 100dvh - ' + (compact ? 118 + 42 * available.length : 468) + 'px)',
        margin: 0,
      } : {
        left: `clamp(4px, ${panelLeft}px, 100% - 330px)`,
        top: `clamp(4px, ${drag.home.y - 160}px, 100dvh - 468px)`,
        margin: 0,
      }}
      onCancel={dismiss} onKeyDown={e => e.stopPropagation()}
      onClick={e => { if (e.target === e.currentTarget) dismiss(); }} data-tool="toolbox">
      {open && <section>
        <header>
          <strong>
            {choice ? <><Pipette size={16} />选择注入效果</> : <><SlidersHorizontal size={16} />数据与状态</>}
          </strong>
          {!choice && !json && <button type="button" disabled={busy} title="查看场景预设" onClick={() => setQuery('场景')} data-tool="toolbox">场景</button>}
          {choice ? <button type="button" onClick={() => { setChoice(undefined); setQuery(''); }} data-tool="toolbox">全部</button> :
          <button type="button" onClick={() => setJson(!json)} data-tool="toolbox">{json ? '列表' : 'JSON'}</button>}
          <button type="button" aria-label="关闭工具箱" onClick={dismiss} data-tool="toolbox"><X size={16} /></button>
        </header>
        {json ? <>
          <textarea value={draft} aria-label="自定义 JSON" spellCheck={false} onChange={e => setDraft(e.target.value)} data-tool="toolbox" />
          <small>数组会整体替换。tasks 会覆盖今日目标。</small>
          <footer>
            <button type="button" disabled={busy} onClick={async () => {
              setBusy(true);
              try {
                const data = await devSim.exportInjection(isNight);
                if (alive.current) setDraft(JSON.stringify(data, null, 2));
              } catch { if (alive.current) setFeedback('读取失败'); }
              finally { if (alive.current) setBusy(false); }
            }} data-tool="toolbox">读取当前</button>
            <button type="button" disabled={busy} onClick={() => inject({
              label: 'JSON', target: '场景', run: () => devSim.applyInjection(JSON.parse(draft)),
            })} data-tool="toolbox">应用注入</button>
          </footer>
        </> : <>
          {!compact && <label><Search size={15} /><input type="search" placeholder="搜索数据、区域或完整工作日" aria-label="搜索注入项"
            value={query} onChange={e => setQuery(e.target.value)} data-tool="toolbox" /></label>}
          <div className="di-list" key={query}>
            {items.map(item => {
              const restoring = undo.current.has(item.key ?? item.label);
              return <button type="button" key={item.target + item.label} disabled={busy} onClick={() => void inject(item)} data-tool="toolbox">
                <span>{item.target}</span>{item.detail ? <div className="di-description">{item.label}<small>{item.detail}</small></div> : item.label}
                {restoring ? <em>恢复</em> : item.replace && <em>覆盖</em>}
                <b>›</b>
              </button>;
            })}
            {!items.length && <small>没有匹配项</small>}
          </div>
          <small>{choice ? '选择一项生效 · Esc 取消' : summary || '选中「滴管」点控件注入，再点吸取 · Esc 返回操作 · F8 收起'}</small>
        </>}
        {feedback && <output>{feedback}</output>}
      </section>}
    </dialog>
    {drag.drop && <div className="di-guide" data-mode={dropTaking ? 'take' : 'inject'}>
      {first && <i data-hit="true" style={{ left: drag.drop.rect.x, top: drag.drop.rect.y, width: drag.drop.rect.width, height: drag.drop.rect.height }} />}
      <span data-unavailable={!first || undefined} style={{ left: drag.drop.point.x, top: drag.drop.point.y }}>
        {dropTaking ? <Pipette size={14} /> : <Droplets size={14} />}{dropHint}
      </span>
    </div>}
    </>, host)}
    {!open && feedback && <output className="di-note">{feedback}</output>}
  </>;
}
