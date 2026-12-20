import { useContext, useEffect, useRef, useState } from 'react';
import { AssistantPreviewContext, devDesktopBridge } from '../engine/devDesktopBridge';
import {
  ArrowRight, BookOpen, ChartNoAxesColumn, Check, CircleCheck, Clipboard, Clock,
  Globe, Inbox, ListChecks, RefreshCw, ShieldCheck, Sliders, Users, X,
} from 'lucide-react';
import {
  featureIds, features, guideFor, nextFeature, progressKey, readProgress,
  type Feature, type GuideContext,
} from '../engine/exploration';
import type { NavTab } from '../types';
import type { SettingsTab } from './SettingsDrawer';
import '../styles/exploration.css';

const icons = {
  goals: ListChecks, timer: Clock, rules: Sliders, guardian: ShieldCheck, companion: Users,
  sync: RefreshCw, extension: Globe, requests: Inbox, review: ChartNoAxesColumn,
};

export function useExploration(observed: Record<Feature, boolean> | null) {
  const [current, select] = useState<Feature>();
  const [done, record] = useState<Feature[]>(() => {
    try { return readProgress(localStorage.getItem(progressKey)); }
    catch { return []; }
  });
  useEffect(() => {
    if (!observed) return;
    const next = featureIds.filter(id => done.includes(id) || observed[id]);
    if (next.length === done.length) return;
    record(next);
    try { localStorage.setItem(progressKey, JSON.stringify(next)); }
    catch { /* Progress remains available for this session. */ }
  }, [observed, done]);

  const first = nextFeature(done) ?? featureIds[0];
  useEffect(() => devDesktopBridge?.onNavigate(nav => {
    if (nav.explore) select(first);
  }), [first]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.key !== 'F1' || e.isComposing || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      select(first);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [first]);

  return {
    current, done, select, open: (id: Feature = first) => select(id),
    reset() {
      select(undefined);
      record([]);
      try { localStorage.removeItem(progressKey); }
      catch { /* The in-memory progress has already been cleared. */ }
    },
  };
}

interface Props {
  guide: ReturnType<typeof useExploration>;
  context: GuideContext;
  copy: (value: string) => Promise<void>;
  go: (tab: NavTab) => void;
  settings: (tab: SettingsTab) => void;
  returnTo?: string;
}

export function FeatureGuide({ guide, context, copy, go, settings, returnTo }: Props) {
  const { current, done, select } = guide;
  const previewAssistant = useContext(AssistantPreviewContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const total = featureIds.length;
  const count = done.length;
  const opened = !!current;
  useEffect(() => {
    if (opened) dialog.current?.showModal();
  }, [opened]);
  const next = nextFeature(done, current);
  const detail = current && guideFor(current, context);
  const demo = import.meta.env.DEV && (current === 'companion' || current === 'sync') && previewAssistant;
  function close() {
    dialog.current?.close();
  }
  return <>
    <button type="button" className="explore-launch" onClick={() => guide.open()}
      title="功能探索 · F1" aria-label={`功能探索，已探索 ${count} 项，共 ${total} 项，按 F1 查看指引`}>
      <BookOpen size={15} /><span>功能探索</span><b>{count}/{total}</b>
    </button>
    {current && detail && <dialog ref={dialog} className="explore" aria-labelledby="explore-title"
      onClose={() => select(undefined)} onKeyDown={e => e.stopPropagation()}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="explore-layout">
        <aside>
          <header>
            <h2 id="explore-title"><BookOpen size={18} />功能探索</h2>
            <div className="explore-progress">
              <span>{count === total ? '全部探索完毕' : '已探索'}</span><strong>{count} / {total}</strong>
            </div>
            <progress value={count} max={total} aria-label="功能探索进度" />
          </header>
          <nav aria-label="功能指引">
            {featureIds.map(id => {
              const Icon = icons[id];
              return <button key={id} type="button" aria-current={id === current ? 'true' : undefined}
                onClick={() => select(id)}>
                <Icon size={16} />{features[id]}
                {done.includes(id) && <CircleCheck size={15} aria-label="已探索" />}
              </button>;
            })}
          </nav>
          <small>自动记录进度 · F1 随时查看</small>
          <select aria-label="选择功能指引" value={current} onChange={e => select(e.target.value as Feature)}>
            {featureIds.map(id => <option key={id} value={id}>
              {done.includes(id) ? '✓ ' : ''}{features[id]}
            </option>)}
          </select>
        </aside>
        <section>
          <button className="icon-btn explore-close" type="button" onClick={close} aria-label="关闭功能探索"><X size={17} /></button>
          <div className="explore-content" key={current}>
            <h3>{features[current]}</h3>
            <div className="explore-milestone">
              {done.includes(current) ? <><CircleCheck size={15} /> 已探索</> : '探索条件'} · {detail.milestone}
            </div>
            <ol>{detail.steps.map(step => <li key={step}>{step}</li>)}</ol>
            <Prompt text={detail.prompt} copy={copy} />
          </div>
          <footer>
            {next ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => select(next)}>
              下一项 · {features[next]}
            </button> : <span />}
            <button type="button" className="btn btn-primary btn-sm" onClick={() => {
              close();
              if (demo) return demo();
              if (returnTo) return;
              if (detail.page) go(detail.page);
              else settings(detail.settings);
            }}>{demo ? '助手同步演示' : returnTo || detail.action}<ArrowRight size={14} /></button>
          </footer>
        </section>
      </div>
    </dialog>}
  </>;
}

function Prompt({ text, copy }: { text: string; copy: Props['copy'] }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('ready'), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <div className="explore-prompt">
    <div>
      <strong>发给助手</strong>
      <button type="button" className="btn btn-sm" aria-live="polite" onClick={async () => {
        try { await copy(text); setStatus('copied'); }
        catch { setStatus('failed'); field.current?.select(); }
      }}>
        {status === 'copied' ? <><Check size={14} />已复制</> : <><Clipboard size={14} />复制提示词</>}
      </button>
    </div>
    <textarea aria-label="助手提示词" ref={field} value={text} readOnly />
    {status === 'failed' && <small role="alert">复制失败，请选中文字后按 Ctrl+C 手动复制。</small>}
  </div>;
}
