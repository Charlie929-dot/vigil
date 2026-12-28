import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlarmClock, ArrowUpRight, CircleAlert, Download, Package, ShieldCheck, Target, Timer } from 'lucide-react';
import type { LauncherState } from '../engine/launcher';
import { thoughtCapacity } from '../engine/thoughtLayout';
import { captionInset } from '../engine/overlayLayout';
import {
  advanceThoughtQueue,
  emptyThoughtQueue,
  hoverThoughtQueue,
  syncThoughtQueue,
  THOUGHT_MAX_VISIBLE,
  type ThoughtBubble,
  type ThoughtQueueState,
} from '../engine/thoughtQueue';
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

const THOUGHT_TICK_MS = 180;

export function LauncherThoughts({ below }: { below?: boolean } = {}) {
  const [state, setState] = useState<LauncherState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [side, setSide] = useState<'left' | 'right'>('left');
  const [queue, setQueue] = useState<ThoughtQueueState>(emptyThoughtQueue);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const capacity = useRef(THOUGHT_MAX_VISIBLE);
  const thoughts = state?.thoughts;
  const thoughtsKey = thoughts
    ? thoughts.map((thought) => [thought.id, thought.kind, thought.text, thought.action].join('\u001f')).join('\u001e')
    : '';
  const thoughtsRef = useRef(thoughts);
  thoughtsRef.current = thoughts;
  const active = !expanded;
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const original = document.title;
    document.title = '';
    const unsubscribe = window.vigilLauncher?.subscribe((next, open, _mode, nextSide) => {
      setState(next);
      setExpanded(open);
      if (nextSide) setSide(nextSide);
    });
    return () => {
      unsubscribe?.();
      document.title = original;
    };
  }, []);

  // Reconcile candidate reminders from the main renderer. A missing `thoughts`
  // field means the main window is visible, ending this ball-only session.
  useLayoutEffect(() => {
    const now = Date.now();
    setQueue((previous) => advanceThoughtQueue(
      syncThoughtQueue(previous, thoughtsRef.current, now),
      now,
      activeRef.current,
      capacity.current,
    ));
  }, [thoughtsKey]);

  // Pause while the quick panel or radial ring is open; resume when collapsed.
  useEffect(() => {
    if (!active) return;
    const advance = () => setQueue((previous) => advanceThoughtQueue(previous, Date.now(), true, capacity.current));
    advance();
    const id = window.setInterval(advance, THOUGHT_TICK_MS);
    return () => window.clearInterval(id);
  }, [active]);

  // Withdrawn reminders may contain details hidden by a privacy change.
  const bubbles = queue.bubbles.filter((bubble) => thoughts?.some((item) => item.id === bubble.id));
  const flipped = below ?? state?.thoughtsBelow ?? false;
  const visibleKey = `${active ? '1' : '0'}|${side}|${flipped}|${
    bubbles.map((bubble) => `${bubble.uid}:${bubble.leavingAt !== undefined ? 'l' : bubble.paused ? 'p' : 'a'}`).join(',')
  }`;

  const reportShape = useCallback(() => {
    const api = window.vigilLauncher;
    if (!api?.reportShape) return;
    if (!activeRef.current || !surfaceRef.current) {
      api.reportShape([]);
      return;
    }
    const nodes = surfaceRef.current.querySelectorAll<HTMLElement>('.thought-slot:not(.is-leaving), .thought-trail');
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
  }, []);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const resize = () => {
      capacity.current = thoughtCapacity(surface.clientHeight);
      const now = Date.now();
      setQueue(previous => advanceThoughtQueue(previous, now, activeRef.current, capacity.current));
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

  const hover = useCallback((uid: number, on: boolean) => {
    setQueue((previous) => hoverThoughtQueue(previous, uid, on, Date.now()));
    window.vigilLauncher?.setThoughtsHover?.(on);
  }, []);

  const open = useCallback((thought: LauncherThought) => {
    window.vigilLauncher?.send('thought:' + thought.id);
  }, []);

  return (
    <div
      ref={surfaceRef}
      className={`launcher-thoughts-surface side-${side}${active ? '' : ' is-hidden'}`}
      style={{ top: captionInset }}
      data-below={flipped}
      data-theme={state?.night ? 'night' : 'day'}
      aria-hidden={!active || undefined}
    >
      {active && bubbles.map((bubble: ThoughtBubble) => (
        <div
          key={bubble.uid}
          className={`thought-slot${bubble.leavingAt !== undefined ? ' is-leaving' : ''}${bubble.paused ? ' is-paused' : ''}`}
          data-kind={bubble.kind}
        >
          <button
            type="button"
            className="thought-bubble"
            data-kind={bubble.kind}
            aria-label={`${bubble.text}，打开${thoughtActionLabel(bubble.action)}`}
            title={`${bubble.text} · 点击打开${thoughtActionLabel(bubble.action)}`}
            onPointerEnter={() => hover(bubble.uid, true)}
            onPointerLeave={() => hover(bubble.uid, false)}
            onFocus={() => hover(bubble.uid, true)}
            onBlur={() => hover(bubble.uid, false)}
            onClick={() => open(bubble)}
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
        </div>
      ))}
      {active && bubbles.some((bubble) => bubble.leavingAt === undefined) && (
        <div className="thought-trail" aria-hidden="true"><i /><i /><i /></div>
      )}
    </div>
  );
}
