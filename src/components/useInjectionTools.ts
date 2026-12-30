import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { targets, type Injection } from './devInjections';

type Point = { x: number; y: number };
const positionKey = 'vigil.dev.injector.position';
function savedPosition(): Point {
  try {
    const p = JSON.parse(localStorage.getItem(positionKey) || 'null');
    if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) return p;
  } catch { /* Storage can be disabled in private windows. */ }
  return { x: 8, y: 64 };
}

type Region = Injection['target'];
const keys = (Object.keys(targets) as Region[]).filter(k => targets[k]);
const selector = keys.map(k => targets[k]).join(',');

export function useInjectionTools(open: boolean, choose: (regions: Region[], point: Point, target: Element) => void) {
  const [mode, setMode] = useState<'inject'>();
  const [home, setHome] = useState(savedPosition);
  const [placed, setPlaced] = useState(() => {
    try { return !!localStorage.getItem(positionKey); } catch { return false; }
  });
  const grip = useRef<Point | undefined>(undefined);
  const [drop, setDrop] = useState<{ target: Element; matches: Region[]; point: Point; rect: DOMRect }>();
  const handler = useRef(choose);
  handler.current = choose;
  useEffect(() => {
    setDrop(undefined);
    if (!mode || open) return;
    document.documentElement.dataset.injectionTool = mode;
    function pick(e: MouseEvent) {
      if (!(e.target instanceof Element) || e.target.closest('.di-tools, .dev-toolbox')) return;
      const el = e.target.closest(selector + ',[data-tool]');
      const control = e.target.closest('button, input, textarea, select, a, [role="button"]');
      if (!el || (control && el !== control && el.contains(control))) return;
      return { target: el, matches: keys.filter(k => el.matches(targets[k])),
        point: { x: Math.max(0, Math.min(innerWidth - 170, e.clientX + 12)), y: Math.max(0, Math.min(innerHeight - 40, e.clientY + 12)) },
        rect: el.getBoundingClientRect() };
    }
    function move(e: PointerEvent) { setDrop(pick(e)); }
    function clear() { setDrop(undefined); }
    function intercept(e: MouseEvent) {
      if (!e.isTrusted || e.button !== 0 || !(e.target instanceof Element) || e.target.closest('.di-tools, .dev-toolbox')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type !== 'click') return;
      clear();
      const hit = pick(e);
      if (hit) handler.current(hit.matches, hit.point, hit.target);
      else setMode(undefined);
    }
    const events = ['pointerdown','mousedown','pointerup','mouseup','click'] as const;
    for (const name of events) window.addEventListener(name, intercept, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('scroll', clear, true);
    return () => {
      delete document.documentElement.dataset.injectionTool;
      for (const name of events) window.removeEventListener(name, intercept, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('scroll', clear, true);
    };
  }, [mode, open]);
  return { mode, setMode, home, placed, drop, handle: {
    onPointerDown(e: ReactPointerEvent<HTMLButtonElement>) {
      e.currentTarget.setPointerCapture(e.pointerId);
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      grip.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    },
    onPointerMove(e: ReactPointerEvent<HTMLButtonElement>) {
      if (!grip.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      const next = { x: Math.max(0, Math.min(innerWidth - r.width, e.clientX - grip.current.x)),
        y: Math.max(0, Math.min(innerHeight - r.height, e.clientY - grip.current.y)) };
      setPlaced(true);
      setHome(next);
      try { localStorage.setItem(positionKey, JSON.stringify(next)); } catch { /* private mode */ }
    },
    onLostPointerCapture() { grip.current = undefined; },
  } };
}
