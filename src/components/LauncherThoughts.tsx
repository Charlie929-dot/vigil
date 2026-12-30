import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlarmClock, ArrowUpRight, CircleAlert, Download, Package, ShieldCheck, Target, Timer } from 'lucide-react';
import type { LauncherState } from '../engine/launcher';
import { thoughtCapacity } from '../engine/thoughtLayout';
import { captionInset } from '../engine/overlayLayout';
import { THOUGHT_MAX_VISIBLE } from '../engine/thoughtQueue';
import { thoughtActionLabel, type LauncherThought } from '../engine/thoughts';
import '../styles/launcher.css';

const thoughtIcons = {
  plan: AlarmClock, timer: Timer, goal: Target, update: Download,
  guardian: ShieldCheck, system: CircleAlert, app: Package,
} satisfies Record<LauncherThought['kind'], typeof AlarmClock>;

function ThoughtIcon({ kind }: Pick<LauncherThought, 'kind'>) {
  const Icon = thoughtIcons[kind];
  return <Icon className="thought-icon" size={15} strokeWidth={2.2} aria-hidden="true" />;
}

// The preview remounts the overlay when the main window is minimized.
let presented: string[] = [];

export function LauncherThoughts({ below }: { below?: boolean } = {}) {
  const [state, setState] = useState<LauncherState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [side, setSide] = useState<'left' | 'right'>('left');
  const [shown, setShown] = useState<string[]>(() => presented);
  const [entering, setEntering] = useState<string>();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [capacity, setCapacity] = useState(THOUGHT_MAX_VISIBLE);
  const active = !expanded && !state?.modal;

  useEffect(() => {
    const original = document.title;
    document.title = '';
    const unsubscribe = window.vigilLauncher?.subscribe((next, open, _mode, nextSide) => {
      if (open || !next?.thoughts) setEntering(undefined);
      setState(next);
      setExpanded(open);
      if (nextSide) setSide(nextSide);
    });
    return () => {
      unsubscribe?.();
      document.title = original;
    };
  }, []);

  const items = state?.thoughts?.slice(0, capacity);
  const ids = items?.map(item => item.id).join('|');
  useEffect(() => {
    if (!active || ids === undefined) return;
    const live = ids ? ids.split('|') : [];
    const kept = shown.filter(id => live.includes(id));
    if (kept.length !== shown.length) {
      presented = kept;
      setShown(kept);
      return;
    }
    const next = live.find(id => !shown.includes(id));
    if (!next || shown.length >= THOUGHT_MAX_VISIBLE) return;
    const reveal = () => {
      presented = [...shown, next];
      setEntering(next);
      setShown(presented);
    };
    if (!shown.length) return reveal();
    const timer = window.setTimeout(reveal, 700);
    return () => window.clearTimeout(timer);
  }, [active, ids, shown]);

  const bubbles = items?.filter(item => shown.includes(item.id)) ?? [];
  const flipped = below ?? state?.thoughtsBelow ?? false;
  const visibleKey = JSON.stringify([active, side, flipped, bubbles]);

  const reportShape = useCallback(() => {
    const api = window.vigilLauncher;
    if (!api?.reportShape) return;
    if (!active || !surfaceRef.current) {
      api.reportShape([]);
      return;
    }
    const nodes = surfaceRef.current.querySelectorAll<HTMLElement>('.thought-slot, .thought-trail');
    const rects: Array<{ x: number; y: number; width: number; height: number }> = [];
    nodes.forEach((node) => {
      if (rects.length >= THOUGHT_MAX_VISIBLE + 1) return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      rects.push({
        x: Math.round(rect.left) - 2,
        y: Math.round(rect.top) - 2,
        width: Math.round(rect.width) + 4,
        height: Math.round(rect.height) + 4,
      });
    });
    api.reportShape(rects);
  }, [active]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const resize = () => {
      setCapacity(Math.min(THOUGHT_MAX_VISIBLE, thoughtCapacity(surface.clientHeight)));
      reportShape();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [reportShape]);

  useLayoutEffect(() => {
    reportShape();
  }, [visibleKey, reportShape]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !surfaceRef.current) return;
    const observer = new ResizeObserver(() => reportShape());
    surfaceRef.current.querySelectorAll('.thought-slot').forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [visibleKey, reportShape]);

  useEffect(() => () => {
    window.vigilLauncher?.reportShape?.([]);
  }, []);

  useEffect(() => () => window.vigilLauncher?.setThoughtsHover?.(false), [active, ids]);

  const open = useCallback((thought: LauncherThought) => {
    window.vigilLauncher?.send('thought:' + thought.id);
  }, []);

  return (
    <div
      ref={surfaceRef}
      className={`launcher-thoughts-surface side-${side}${active ? '' : ' is-hidden'}`}
      style={{ top: captionInset }}
      data-below={flipped}
      data-palette={state?.palette} data-shape={state?.shape} data-theme={state?.night ? 'night' : 'day'}
      aria-hidden={!active || undefined}
    >
      {active && bubbles.map((bubble) => (
        <div
          key={bubble.id}
          className="thought-slot"
          data-entering={entering === bubble.id}
          onPointerEnter={() => window.vigilLauncher?.setThoughtsHover?.(true)}
          onPointerLeave={() => window.vigilLauncher?.setThoughtsHover?.(false)}
          data-kind={bubble.kind}
        >
          <button
            type="button"
            className="thought-bubble"
            data-kind={bubble.kind}
            aria-label={`${bubble.text}，打开${thoughtActionLabel(bubble.action)}`}
            title={`${bubble.text} · 点击打开${thoughtActionLabel(bubble.action)}`}
            onClick={() => open(bubble)} data-tool="command"
          >
            <svg className="thought-cloud" viewBox="0 0 220 76" preserveAspectRatio="none" aria-hidden="true">
              <path vectorEffect="non-scaling-stroke" d="M18 51 C-2 48 -2 24 21 23
                C20 11 40 5 57 10 C66 0 94 0 106 7 C121 -1 147 1 155 10
                C174 3 196 11 196 21 C221 20 226 46 204 51
                C207 64 184 71 166 65 C158 76 130 76 117 69
                C104 77 77 75 68 67 C47 74 19 68 18 51 Z" />
            </svg>
            <ThoughtIcon kind={bubble.kind} />
            <span className="thought-text">
              {bubble.text.split(/(?<=[：，])(?=[^：，]*$)/u).map((phrase, index) => (
                <span key={index}>{phrase.endsWith('：') ? <strong>{phrase}</strong> : phrase}</span>
              ))}
            </span>
            <span className="thought-jump" aria-hidden="true"><ArrowUpRight size={15} strokeWidth={2.4} /></span>
          </button>
          <button type="button" className="thought-close" title="关闭这条气泡"
            aria-label={`关闭气泡：${bubble.text}`}
            onClick={() => window.vigilLauncher?.send('dismiss:' + bubble.id)} data-tool="command">×</button>
        </div>
      ))}
      {active && bubbles.length > 0 && (
        <div className="thought-trail" aria-hidden="true"><i /><i /><i /></div>
      )}
    </div>
  );
}
