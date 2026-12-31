import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import {
  Activity, ArrowLeft, ArrowRight, BookOpen, ChartNoAxesColumn, Check, CircleCheck,
  Clipboard, Clock, Compass, EyeOff, Globe, Inbox, Layers, LayoutGrid, LifeBuoy,
  ListChecks, Maximize2, Moon, Monitor, MousePointerClick, PackagePlus, RefreshCw, Search, ShieldCheck,
  Sliders, Sparkles, Users, Volume2, X,
} from 'lucide-react';
import {
  featureGroups, featureIds, features, featureSummary, guideFor, loadSavedProgress, matchesFeature,
  introductions, suggestedFeatures, nextFeature, progressKey, type Feature, type FeatureGroupId, type GuideContext,
  type TourTarget,
} from '../engine/exploration';
import { inTour, readTourClipboard, sendTourCommand, tourId } from '../engine/tourFrame';
import { tourLive } from '../engine/tourLive';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';
import '../styles/exploration.css';

const icons: Record<Feature, typeof BookOpen> = {
  timer: Clock,
  flow: Activity,
  deadline: Clock,
  zen: Maximize2,
  updates: RefreshCw,
  soundscape: Volume2,
  goals: ListChecks,
  focusExpect: Monitor,
  curfew: Moon,
  appGroups: Layers,
  websites: Globe,
  appDetect: PackagePlus,
  requests: Inbox,
  emergency: LifeBuoy,
  breathGate: Sparkles,
  guardian: ShieldCheck,
  companion: Users,
  sync: RefreshCw,
  ruleCollab: Sliders,
  extension: Compass,
  orbit: Activity,
  thoughts: Sparkles,
  review: ChartNoAxesColumn,
  quotas: Clock,
  privacy: EyeOff,
};

export interface ActiveTour {
  feature: Feature;
  step: number;
  forceNavigate?: boolean;
}

export function useExploration(observed: Partial<Record<Feature, boolean>> | null) {
  const [hubOpen, setHubOpen] = useState(false);
  const [tour, setTour] = useState<ActiveTour | null>(() => inTour
    ? { feature: featureIds.find(id => id === tourId) ?? 'timer', step: 0 } : null);
  const [done, record] = useState<Feature[]>(() => inTour ? [] : loadSavedProgress());

  const saveProgress = (next: Feature[]) => {
    record(next);
    try { localStorage.setItem(progressKey, JSON.stringify(next)); }
    catch { /* Progress remains available for this session. */ }
  };

  useEffect(() => {
    if (inTour || tour || !observed) return;
    const next = featureIds.filter(id => done.includes(id) || Boolean(observed[id]));
    if (next.length === done.length) return;
    saveProgress(next);
  }, [observed, done, tour]);

  useEffect(() => {
    if (inTour || tour || hubOpen || !observed) return;
    const actions: Record<string, Feature> = {
      'zen-btn': 'zen', 'soundscape-toggle': 'soundscape', 'soundscape-mixer-btn': 'soundscape',
      'rules-tab-0': 'curfew', 'rules-tab-1': 'appGroups', 'rules-tab-2': 'websites',
      'orbit-ball': 'orbit', 'orbit-status': 'orbit', 'settings-breath': 'breathGate',
    };
    const observeAction = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('button:enabled, input:enabled')) return;
      const key = event.target.closest<HTMLElement>('[data-tour]')?.dataset.tour;
      const id = key && actions[key];
      if (id && !done.includes(id)) saveProgress([...done, id]);
    };
    // Let controlled inputs commit their new value before recording exploration progress.
    document.addEventListener('click', observeAction);
    return () => document.removeEventListener('click', observeAction);
  }, [done, hubOpen, tour, !!observed]);

  const open = (id?: Feature) => {
    if (inTour) return sendTourCommand(id ?? 'hub');
    setHubOpen(!id);
    setTour(id ? { feature: id, step: 0 } : null);
  };
  const closeTour = () => inTour ? sendTourCommand('exit') : setTour(null);
  const returnToHub = () => open();

  useEffect(() => devDesktopBridge?.onNavigate(nav => {
    if (nav.explore && !inTour) {
      open(typeof nav.explore === 'string' ? nav.explore : undefined);
    }
  }), []);

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        e.key !== 'F1' ||
        e.isComposing ||
        e.defaultPrevented ||
        document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .zen-backdrop, .tour-layer')
      ) return;
      e.preventDefault();
      open();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  return {
    hubOpen,
    setHubOpen,
    tour,
    setTour,
    done,
    open,
    startTour: open,
    closeTour,
    returnToHub,
    reset() {
      if (inTour) return sendTourCommand('hub');
      tourLive.set(null);
      setHubOpen(false);
      setTour(null);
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
  onNavigateTour: (target: TourTarget) => void;
}

export function FeatureGuide({ guide, context, copy, onNavigateTour }: Props) {
  const { hubOpen, setHubOpen, tour, setTour, done, startTour, returnToHub } = guide;

  const dialog = useRef<HTMLDialogElement>(null);
  const ignoreClose = useRef(false);
  const [groupFilter, setGroupFilter] = useState<FeatureGroupId | 'all' | 'start'>('start');
  const [pendingOnly, setPendingOnly] = useState(false);
  const catalog = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [promptFeature, setPromptFeature] = useState<Feature | null>(null);

  const total = featureIds.length;
  const count = done.length;

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (hubOpen && !el.open) {
      showDialog(el);
      search.current?.focus();
    } else if (!hubOpen && el.open) {
      closeDialog(el);
    }
  }, [hubOpen]);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return () => {
      if (el.open) {
        ignoreClose.current = true;
        closeDialog(el);
      }
    };
  }, []);

  function closeHub() {
    setPromptFeature(null);
    setHubOpen(false);
  }
  const exploreBackdrop = useDialogBackdrop(closeHub);

  const normalizedQuery = query.trim().toLowerCase();

  useEffect(() => {
    setPromptFeature(null);
    catalog.current?.scrollTo(0, 0);
  }, [groupFilter, normalizedQuery, pendingOnly]);

  function resetFilters() {
    setQuery('');
    setGroupFilter('all');
    setPendingOnly(false);
    search.current?.focus();
  }

  const groupedCards = useMemo(() => {
    if (groupFilter === 'start' && !normalizedQuery) {
      const items = suggestedFeatures(done).filter(id => !pendingOnly || !done.includes(id));
      return items.length ? [{ group: { id: 'start', label: '常用与已探索', tagline: '选「全部」或搜索可找进阶指引。' }, items }] : [];
    }
    return featureGroups
      .filter(g => groupFilter === 'all' || groupFilter === 'start' || g.id === groupFilter)
      .map(group => {
        const items = featureIds
          .filter(id => featureSummary(id).group === group.id)
          .filter(id => (!pendingOnly || !done.includes(id)) && matchesFeature(id, normalizedQuery));
        return { group, items };
      })
      .filter(section => section.items.length > 0);
  }, [groupFilter, normalizedQuery, pendingOnly, done]);
  const results = groupedCards.flatMap(section => section.items);

  const activePromptDetail = promptFeature ? guideFor(promptFeature, context) : null;

  if (inTour) return tour && <GuidedTourOverlay
    tour={tour} context={context} copy={copy}
    onNavigateTour={onNavigateTour}
    onStepChange={(step, forceNavigate = false) => setTour({ feature: tour.feature, step, forceNavigate })}
    onComplete={mode => sendTourCommand(mode)}
    onReturnToHub={returnToHub}
  />;

  return <>
    <button
      type="button"
      className="explore-launch"
      onClick={() => guide.open()}
      title="功能探索 · F1"
      aria-label={`功能探索，已探索 ${count} 项，共 ${total} 项，按 F1 打开`} data-tool="command"
    >
      <BookOpen size={15} /><span>功能探索</span><b>{count}/{total}</b>
    </button>

    <dialog
      ref={dialog}
      className="explore"
      aria-labelledby="explore-title"
      onCancel={(e) => {
        if (promptFeature) {
          e.preventDefault();
          setPromptFeature(null);
        }
      }}
      onClose={() => {
        if (ignoreClose.current) {
          ignoreClose.current = false;
          return;
        }
        setPromptFeature(null);
        setHubOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && promptFeature && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          setPromptFeature(null);
          return;
        }
        e.stopPropagation();
      }}
      {...exploreBackdrop}
    >
      <div className="explore-hub">
        <header className="explore-hub-head">
          <div className="explore-hub-title">
            <h2 id="explore-title"><BookOpen size={18} />功能探索</h2>
            <p>演示使用示例数据，退出即清空。实际使用功能后才会记录进度。</p>
          </div>
          <div className="explore-hub-meta">
            <div className="explore-progress-pill">
              <span>{count === total ? '全部已探索' : '已探索'}</span>
              <strong>{count} / {total}</strong>
              <progress value={count} max={total} aria-label="功能探索进度" />
            </div>
            <button className="icon-btn" type="button" onClick={closeHub} aria-label="关闭功能探索" data-tool="command">
              <X size={17} />
            </button>
          </div>
        </header>

        <div className="explore-toolbar">
          <div className="explore-tabs" role="group" aria-label="功能分组筛选">
            <button type="button" aria-pressed={groupFilter === 'start'} className={groupFilter === 'start' ? 'is-active' : ''}
              onClick={() => { setGroupFilter('start'); setQuery(''); }} data-tool="command">常用</button>
            <button
              type="button"
              aria-pressed={groupFilter === 'all'}
              className={groupFilter === 'all' ? 'is-active' : ''}
              onClick={() => setGroupFilter('all')} data-tool="command"
            >
              <LayoutGrid size={13} />
              全部
              <span>{total}</span>
            </button>
            {featureGroups.map(g => {
              const groupCount = featureIds.filter(id => featureSummary(id).group === g.id).length;
              return (
                <button
                  key={g.id}
                  type="button"
                  aria-pressed={groupFilter === g.id}
                  className={groupFilter === g.id ? 'is-active' : ''}
                  onClick={() => setGroupFilter(g.id)} data-tool="command"
                >
                  {g.label}
                  <span>{groupCount}</span>
                </button>
              );
            })}
          </div>
          <label className="explore-search">
            <Search size={14} />
            <input
              ref={search}
              type="search"
              aria-label="搜索功能、快捷键或配置提示词"
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' && results.length >= 1) {
                  e.preventDefault();
                  startTour(results[0]);
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  catalog.current?.querySelector<HTMLButtonElement>('.explore-card-main')?.focus();
                }
              }}
              placeholder="搜索功能、快捷键…"
              value={query}
              onChange={e => setQuery(e.target.value)} data-tool="search"
            />
            {query && (
              <button
                type="button"
                className="explore-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery('');
                  search.current?.focus();
                }} data-tool="command"
              >
                <X size={13} />
              </button>
            )}
          </label>
        </div>

        <div className="explore-results">
          <button type="button" aria-pressed={pendingOnly} onClick={() => setPendingOnly(v => !v)} data-tool="command">
            {pendingOnly && <Check size={13} />}只看未探索
          </button>
          <span role="status">{results.length} 项{results.length === 1 && normalizedQuery ? ' · 回车体验' : ''}</span>
          {(pendingOnly || normalizedQuery || groupFilter !== 'all') &&
            <button type="button" onClick={resetFilters} data-tool="command">清空筛选</button>}
        </div>
        <div className="explore-catalog" ref={catalog}>
          {groupedCards.length === 0 ? (
            <div className="explore-empty">
              {normalizedQuery ? '没有匹配的功能，试试更短的关键词或清空筛选。' : '已看完当前列表。清空筛选可查看全部进阶指引。'}
            </div>
          ) : (
            groupedCards.map(({ group, items }) => {
              const allInGroup = group.id === 'start' ? suggestedFeatures(done) : featureIds.filter(id => featureSummary(id).group === group.id);
              const doneInGroup = allInGroup.filter(id => done.includes(id)).length;
              return (
                <section key={group.id} className="explore-group">
                  <div className="explore-group-head">
                    <div>
                      <h3>{group.label}</h3>
                      <span>{group.tagline}</span>
                    </div>
                    <small>{doneInGroup} / {allInGroup.length} 已探索</small>
                  </div>
                  <div className="explore-grid">
                    {items.map(id => {
                      const Icon = icons[id];
                      const meta = featureSummary(id);
                      const explored = done.includes(id);
                      return (
                        <article key={id} className={`explore-card${explored ? ' is-done' : ''}`}>
                          <button
                            type="button"
                            className="explore-card-main"
                            onClick={() => startTour(id)} data-tool="command"
                          >
                            <div className="explore-card-top">
                              <span className="explore-card-icon"><Icon size={16} /></span>
                              <strong>{features[id]}</strong>
                              {explored && <CircleCheck size={15} className="explore-card-check" aria-label="已探索" />}
                            </div>
                            <p className="explore-card-desc">{introductions[id]}</p>
                            <div className="explore-card-foot">
                              <div className="explore-card-tags">
                                {meta.shortcut && <kbd>{meta.shortcut}</kbd>}
                                {meta.hasConfigPrompt && <span className="explore-tag-prompt">含配置提示词</span>}
                              </div>
                              <span className="explore-card-cta">
                                {explored ? '再次体验' : '体验演示'}
                                <ArrowRight size={13} />
                              </span>
                            </div>
                          </button>
                          {meta.hasConfigPrompt && (
                            <button
                              type="button"
                              className={`explore-card-prompt-btn${promptFeature === id ? ' is-open' : ''}`}
                              onClick={() => setPromptFeature(prev => (prev === id ? null : id))}
                              aria-expanded={promptFeature === id}
                              title="查看并复制配置提示词" data-tool="command"
                            >
                              <Clipboard size={12} />
                              配置提示词
                            </button>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>

        {activePromptDetail?.prompt && (
          <div className="explore-prompt-drawer">
            <PromptBox key={promptFeature}
              title={`${activePromptDetail.name} · ${activePromptDetail.promptLabel || '配置提示词'}`}
              text={activePromptDetail.prompt}
              copy={copy}
              onClose={() => setPromptFeature(null)}
            />
          </div>
        )}
      </div>
    </dialog>

    {tour && <TourWindow key={tour.feature} feature={tour.feature} guide={guide} />}
  </>;
}

function TourWindow({ feature, guide }: { feature: Feature; guide: Props['guide'] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [run, restart] = useState(0);
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    showDialog(el);
    return () => {
      closeDialog(el);
    };
  }, []);
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (
        event.source !== frame.current?.contentWindow ||
        event.origin !== window.location.origin ||
        event.data?.type !== 'vigil-tour'
      ) {
        return;
      }
      const { command } = event.data;
      if (command === 'exit') guide.closeTour();
      else if (command === 'hub') guide.returnToHub();
      else if (command === feature) restart(n => n + 1);
      else if (featureIds.includes(command)) guide.startTour(command);
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [feature, guide]);
  const url = new URL(window.location.href);
  url.hash = '';
  url.search = '?tour=' + feature;
  const next = nextFeature(guide.done, feature);
  if (next) url.searchParams.set('next', next);
  return <dialog className="tour-window" aria-label="独立演示" ref={dialog}
    onCancel={e => { e.preventDefault(); guide.returnToHub(); }}
    onKeyDown={e => e.stopPropagation()}>
    <header>
      <strong>演示 · {features[feature]}</strong>
      <span>示例数据 · 模拟桌面、服务和剪贴板 · 退出即清空</span>
      <button className="btn btn-sm" onClick={() => restart(n => n + 1)} data-tool="command">重新体验</button>
      <button className="btn btn-sm" onClick={guide.returnToHub} data-tool="command">目录</button>
      <button className="btn btn-sm btn-primary" onClick={guide.closeTour} data-tool="command">退出演示</button>
    </header>
    <iframe key={run} ref={frame} title={features[feature]} src={url.href}
      onLoad={() => frame.current?.focus()} />
  </dialog>;
}

interface TourOverlayProps {
  tour: ActiveTour;
  context: GuideContext;

  copy: (value: string) => Promise<void>;
  onNavigateTour: (target: TourTarget) => void;
  onStepChange: (step: number, forceNavigate?: boolean) => void;
  onComplete: (mode: 'hub' | Feature) => void;
  onReturnToHub: () => void;
}

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function GuidedTourOverlay({
  tour,
  context,
  copy,
  onNavigateTour,
  onStepChange,
  onComplete,
  onReturnToHub,
}: TourOverlayProps) {
  const detail = guideFor(tour.feature, context);
  const stepIndex = Math.min(tour.step, detail.tourSteps.length - 1);
  const step = detail.tourSteps[stepIndex];
  const isLast = stepIndex >= detail.tourSteps.length - 1;
  const requestedNext = new URLSearchParams(window.location.search).get('next');
  const nextId = featureIds.find(id => id === requestedNext && id !== tour.feature);
  // Dependent steps require the preceding action, e.g. an actual goal to split.
  const canAdvance = !step.waitFor || (step.target.view === 'orbit' && tour.feature !== 'quotas') || step.selector?.includes('rules-tab-');
  const goBack = () => {
    const previous = detail.tourSteps[stepIndex - 1];
    if (!previous) return;
    const visible = previous.selector && document.querySelector(previous.selector)?.getClientRects().length;
    if (previous.target.view === 'today' && !visible) {
      onStepChange(Math.max(0, stepIndex - 2), true);
      return;
    }
    onStepChange(stepIndex - 1, true);
  };
  const [rect, setRect] = useState<SpotlightRect | null>(null);
  const [viewport, setViewport] = useState(() => ({ vw: window.innerWidth, vh: window.innerHeight }));
  const [promptOpen, setPromptOpen] = useState(false);
  const [copied, showCopy] = useState('');
  useEffect(() => {
    let timer: number;
    function preview() {
      showCopy(readTourClipboard());
      window.clearTimeout(timer);
      timer = window.setTimeout(() => showCopy(''), 4200);
    }
    window.addEventListener('tour-copy', preview);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('tour-copy', preview);
    };
  }, []);
  const [compact, setCompact] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isLast) return;
    function clearSpace(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('.tour-layer')) setCompact(true);
    }
    document.addEventListener('pointerdown', clearSpace, true);
    return () => document.removeEventListener('pointerdown', clearSpace, true);
  }, [isLast]);
  const [cardSize, setCardSize] = useState({ width: 396, height: 250 });

  useEffect(() => {
    setPromptOpen(false);
  }, [tour.feature, stepIndex]);

  // Clear tourLive only when unmounting the entire overlay
  useEffect(() => () => { tourLive.set(null); }, []);

  // Preserve the UI opened by a real click. Route manual jumps and cross-view steps.
  useEffect(() => {
    if (stepIndex === 0 || tour.forceNavigate || (step.target.view === 'settings' && step.target.settingsTab === 'companion')) {
      onNavigateTour(step.target);
    }
    if (!step.liveEffect) {
      tourLive.set(null);
      return;
    }
    if (tourLive.get() === step.liveEffect) return;
    const nextEffect = step.liveEffect;
    const effectTimer = window.requestAnimationFrame(() => {
      tourLive.set(nextEffect);
    });
    return () => {
      window.cancelAnimationFrame(effectTimer);
    };
  }, [tour.feature, stepIndex, tour.forceNavigate, step.liveEffect]);

  // Hands-on detection: wait for the user to actually click the spotlighted real UI element
  useEffect(() => {
    if (isLast || !step.waitFor || !step.selector) return;
    const selector = step.selector;
    let pending: number | undefined;
    const onDocClick = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(selector)) return;
      if (!e.target.closest('button:not(:disabled), input') || e.target.closest('[inert]')) return;
      const next = detail.tourSteps[stepIndex + 1];
      if (pending !== undefined || e.target.closest('[data-tour="timer-duration-close"]') && step.selector?.includes('timer-presets')) return;
      // Let React finish the original action (including form submission) before changing views.
      pending = window.setTimeout(() => {
        onStepChange(stepIndex + 1, next.target.view !== step.target.view && step.target.view !== 'orbit');
      }, 0);
    };
    document.addEventListener('click', onDocClick, true);
    return () => {
      document.removeEventListener('click', onDocClick, true);
      window.clearTimeout(pending);
    };
  }, [tour.feature, stepIndex, isLast, step.waitFor, step.selector, step.target.view]);

  // Locate and track the highlighted DOM element
  useEffect(() => {
    const syncViewport = () => {
      setViewport((prev) =>
        prev.vw === window.innerWidth && prev.vh === window.innerHeight
          ? prev
          : { vw: window.innerWidth, vh: window.innerHeight },
      );
    };
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  useEffect(() => {
    if (!step.selector) {
      setRect(null);
      return;
    }
    let cancelled = false;
    let scrolled = false;

    const updateRect = (next: SpotlightRect | null) => {
      setRect((prev) => {
        if (prev === next) return prev;
        if (!prev || !next) return next;
        if (
          prev.top === next.top &&
          prev.left === next.left &&
          prev.width === next.width &&
          prev.height === next.height
        ) {
          return prev;
        }
        return next;
      });
    };

    const measure = () => {
      if (cancelled || !step.selector) return false;
      const el = document.querySelector(step.selector) as HTMLElement | null;
      if (tracked !== el) {
        if (tracked) resize.unobserve(tracked);
        tracked = el;
        if (el) resize.observe(el);
      }
      if (!el) { updateRect(null); return false; }
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) { updateRect(null); return false; }
      if (!scrolled) {
        scrolled = true;
        if (box.top < 70 || box.bottom > window.innerHeight - 70) {
          el.scrollIntoView({ behavior: 'instant', block: 'center' });
        }
      }
      updateRect({
        top: Math.round(Math.max(8, box.top - 6)),
        left: Math.round(Math.max(8, box.left - 6)),
        width: Math.round(Math.min(window.innerWidth - 16, box.width + 12)),
        height: Math.round(Math.min(window.innerHeight - 16, box.height + 12)),
      });
      return true;
    };

    let frame = 0;
    const onReflow = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    onReflow();
    const observer = new MutationObserver(onReflow);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'class'] });
    const resize = new ResizeObserver(onReflow);
    resize.observe(document.body);
    let tracked: Element | null = null;
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      cancelled = true;
      observer.disconnect();
      resize.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [tour.feature, stepIndex, step.selector]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const measure = () => {
      const box = card.getBoundingClientRect();
      setCardSize({ width: box.width, height: box.height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    measure();
    return () => observer.disconnect();
  }, []);

  // Keyboard navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || document.querySelector('dialog[open]:modal')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (e.key === 'Escape' && document.querySelector('.zen-backdrop')) {
        if (tour.feature === 'zen') {
          const exitingPure = step.selector === '[data-tour="zen-pure-btn"]' &&
            detail.tourSteps[stepIndex - 1]?.selector === '[data-tour="zen-pure-btn"]';
          if (step.selector === '[data-tour="zen-exit-btn"]' || exitingPure) {
            onStepChange(Math.min(stepIndex + 1, detail.tourSteps.length - 1));
          }
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onReturnToHub();
      } else if (!typing && e.key === 'ArrowRight') {
        e.preventDefault();
        if (isLast) onComplete(nextId ?? 'hub');
        else if (canAdvance) onStepChange(stepIndex + 1, true);
      } else if (!typing && e.key === 'ArrowLeft' && stepIndex > 0) {
        e.preventDefault();
        goBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isLast, nextId, stepIndex, canAdvance, tour.feature, step.selector, detail.tourSteps, onReturnToHub, onComplete, onStepChange]);

  // Smart viewport-safe positioning for the coachmark card
  const cardPos = useMemo(() => {
    const { vw, vh } = viewport;
    const margin = 16;
    const gap = 14;
    const cw = Math.min(cardSize.width, vw - margin * 2);
    const ch = Math.min(cardSize.height, vh - margin * 2);

    if (!rect) {
      return {
        left: Math.round((vw - cw) / 2),
        top: Math.max(margin, vh - ch - 28),
      };
    }

    const clampX = (x: number) => Math.max(margin, Math.min(vw - cw - margin, x));
    const clampY = (y: number) => Math.max(margin, Math.min(vh - ch - margin, y));

    if (rect.top + rect.height + gap + ch <= vh - margin) {
      return { left: clampX(rect.left + rect.width / 2 - cw / 2), top: rect.top + rect.height + gap };
    }
    if (rect.top - gap - ch >= margin) {
      return { left: clampX(rect.left + rect.width / 2 - cw / 2), top: rect.top - gap - ch };
    }
    if (rect.left + rect.width + gap + cw <= vw - margin) {
      return { left: rect.left + rect.width + gap, top: clampY(rect.top + rect.height / 2 - ch / 2) };
    }
    if (rect.left - gap - cw >= margin) {
      return { left: rect.left - gap - cw, top: clampY(rect.top + rect.height / 2 - ch / 2) };
    }
    return { left: clampX(vw - cw - 24), top: clampY(vh - ch - 24) };
  }, [rect, cardSize.width, cardSize.height, viewport]);

  const Icon = icons[tour.feature];

  return (
    <div className="tour-layer" data-target={step.selector} aria-live="polite">
      {copied && <button type="button" className="tour-clipboard" onClick={() => showCopy('')} data-tool="command">
        <strong>已复制到演示剪贴板，系统剪贴板未改变</strong>
        <X size={14} aria-hidden="true" />
        <span>{copied}</span>
      </button>}
      <div
        className={`tour-spotlight${rect ? ' is-visible' : ''}`}
        aria-hidden="true"
        style={rect ? {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        } : undefined}
      />

      <div
        ref={cardRef}
        className={compact ? "tour-card compact" : "tour-card"}
        role="dialog"
        aria-label={`功能引导：${detail.name}`}
        style={{ top: cardPos.top, left: cardPos.left }}
      >
        <div className="tour-card-head">
          <div className="tour-card-badge">
            <Icon size={14} />
            <span>{detail.name}</span>
            <small>{stepIndex + 1} / {detail.tourSteps.length}</small>
          </div>
          <div className="tour-card-controls">
            <button type="button" className="tour-link-btn" onClick={() => setCompact(v => !v)} data-tool="command">
              {compact ? '展开指引' : '收起指引'}
            </button>
          </div>
        </div>

        <div className="tour-dots" aria-hidden="true">
          {detail.tourSteps.map((_, idx) => (
            <span key={idx} className={idx === stepIndex ? 'is-active' : idx < stepIndex ? 'is-past' : ''} />
          ))}
        </div>

        <div className="tour-path-pill">{step.path}</div>

        {step.actionHint && (
          <div className="tour-action-cue">
            <MousePointerClick size={14} />
            <span>{step.actionHint}</span>
          </div>
        )}

        <h4 className="tour-step-title">{step.title}</h4>
        <p className="tour-step-body">{step.body}</p>
        {step.more && (
          <details key={tour.feature + stepIndex} className="tour-step-body">
            <summary data-tool="command">更多用法</summary>
            {step.more}
          </details>
        )}

        {step.tip && (
          <div className="tour-step-tip">
            <Sparkles size={13} />
            <span>{step.tip}</span>
          </div>
        )}

        {step.prompt && (
          <div className="tour-prompt-section">
            <div className="tour-prompt-bar">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPromptOpen(v => !v)} data-tool="command"
              >
                {promptOpen ? '收起提示词' : '查看配置提示词'}
              </button>
              <QuickCopyButton label={step.promptLabel || '复制配置提示词'} text={step.prompt} copy={copy} />
            </div>
            {promptOpen && (
              <textarea
                className="tour-prompt-textarea"
                aria-label="配置提示词"
                value={step.prompt}
                readOnly data-tool="readonly"
              />
            )}
          </div>
        )}

        <div className="tour-card-foot">
          <div>
            {stepIndex > 0 ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={goBack} data-tool="command">
                <ArrowLeft size={13} />上一步
              </button>
            ) : (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onReturnToHub} data-tool="command">
                返回目录
              </button>
            )}
          </div>
          <div className="tour-foot-right">
            {isLast ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onComplete('hub')} data-tool="command"
                >
                  回目录
                </button>
                {nextId && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onComplete(nextId)} data-tool="command"
                  >
                    下一项<ArrowRight size={13} />
                  </button>
                )}
              </>
            ) : !canAdvance ? (
              <button type="button" className="btn btn-sm" onClick={() => setCompact(true)} data-tool="command">自由操作</button>
            ) : (
              <button
                type="button"
                className={step.waitFor ? 'btn btn-ghost btn-sm' : 'btn btn-primary btn-sm'}
                onClick={() => onStepChange(stepIndex + 1, true)} data-tool="command"
              >
                {step.waitFor ? '跳过此步' : '下一步'}<ArrowRight size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function QuickCopyButton({ label, text, copy }: { label: string; text: string; copy: Props['copy'] }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('ready'), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  return (
    <button
      type="button"
      className="btn btn-primary btn-sm"
      aria-live="polite"
      onClick={async () => {
        try { await copy(text); setStatus('copied'); }
        catch { setStatus('failed'); }
      }} data-tool="command"
    >
      {status === 'copied' ? <CopySuccess /> : status === 'failed' ? '复制失败' : <><Clipboard size={13} />{label}</>}
    </button>
  );
}

function PromptBox({
  title,
  text,
  copy,
  onClose,
}: {
  title: string;
  text: string;
  copy: Props['copy'];
  onClose: () => void;
}) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('ready'), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  return (
    <div className="explore-prompt">
      <div className="explore-prompt-head">
        <strong>{title}</strong>
        <div className="explore-prompt-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            aria-live="polite"
            onClick={async () => {
              try { await copy(text); setStatus('copied'); }
              catch { setStatus('failed'); field.current?.select(); }
            }} data-tool="command"
          >
            {status === 'copied' ? <CopySuccess /> : <><Clipboard size={14} />复制提示词</>}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="收起配置提示词" data-tool="command">
            <X size={15} />
          </button>
        </div>
      </div>
      <textarea aria-label="配置提示词" ref={field} value={text} readOnly data-tool="readonly" />
      {status === 'failed' && <small role="alert">复制失败，请选中文字后按 Ctrl+C 手动复制。</small>}
    </div>
  );
}
