import { useEffect, useRef, type PointerEvent as ReactPointer } from 'react';
import type { TreeAction } from '../engine/goalTree';
import type { FocusTask } from '../types';

type Move = Extract<TreeAction, { op: 'move' }>;
type Hit = { element: HTMLElement; place: Move['place'] | 'focus'; target?: string; hint: string };
export type GoalFocusDrop = {
  hint: (id: string) => string;
  drop: (id: string) => void;
};

export function rowZone(y: number, height: number) {
  const edge = Math.min(13, height * 0.29);
  return y < edge ? 'before' : y >= height - edge ? 'after' : 'inside';
}

function locate(
  board: HTMLElement,
  x: number,
  y: number,
  excluded: Set<string>,
  draggedId: string,
  focusHint?: (id: string) => string,
): Hit | undefined {
  const el = document.elementFromPoint(x, y);
  if (!el) return;
  const focusZone = focusHint ? el.closest<HTMLElement>('[data-zone="focus"]') : null;
  if (focusZone && focusHint) return { element: focusZone, place: 'focus', hint: focusHint(draggedId) };
  if (!board.contains(el)) return;
  const zone = el.closest<HTMLElement>('[data-zone]');
  if (zone) {
    const active = zone.dataset.zone === 'active';
    return {
      element: zone,
      place: active ? 'active' : 'backlog',
      hint: active ? '放到今日目标顶层' : '移到待安排',
    };
  }
  if (el.closest('.gt-tools')) return;
  const item = el.closest<HTMLElement>('.gt-item');
  let tree = el.closest<HTMLElement>('.gt-tree');
  if (!tree) {
    const list = el.closest<HTMLElement>('.gt-pool,.gt-live,.gt-scroll');
    if (!list) return;
    if (list.matches('.gt-pool')) return { element: list, place: 'backlog', hint: '移到待安排' };
    const last = board.querySelector<HTMLElement>('.gt-live > .gt-tree:last-child');
    if (!last) return { element: list, place: 'active', hint: '放到今日目标顶层' };
    tree = last;
  }
  let place: ReturnType<typeof rowZone> = 'after';
  if (item) {
    const r = item.getBoundingClientRect();
    place = rowZone(y - r.top, r.height);
  }
  // At a shared bottom edge, moving left follows the branch back to its parent.
  while (place === 'after' && !tree.nextElementSibling) {
    const parent: HTMLElement | null | undefined = tree.parentElement?.closest<HTMLElement>('.gt-tree');
    if (!parent || x >= tree.getBoundingClientRect().left + 12) break;
    tree = parent;
  }
  const target = tree.dataset.node;
  if (!target || excluded.has(target)) return;
  const name = tree.querySelector('.gt-label')?.textContent ?? '';
  const hint =
    place === 'inside' ? '追加子任务 · ' : place === 'before' ? '同级插到前面 · ' : '同级插到后面 · ';
  return { element: tree, target, place, hint: hint + name };
}

import type { ScheduleHandle } from './GoalSchedule';
export function useGoalDrag(
  tasks: FocusTask[],
  submit: (action: Move) => void,
  _openTime: (id: string) => void,
  timeline: React.RefObject<ScheduleHandle | null>,
  focusDrop?: GoalFocusDrop,
) {
  const suppressClick = useRef(false);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  function beginDrag(e: ReactPointer<HTMLElement>) {
    if (e.isPrimary) suppressClick.current = false;
    if (e.button !== 0 || !e.isPrimary || stop.current) return;
    const targetEl = e.target as Element;
    if (targetEl.closest('.gt-rename')) return;
    const grip = !!targetEl.closest('.gt-grip');
    if (!grip && targetEl.closest('button, input, textarea, label, select, a')) return;
    const touch = e.pointerType === 'touch';
    const source = e.currentTarget.closest<HTMLElement>('.gt-tree')!;
    const board = source.closest<HTMLElement>('.gt-board')!;
    const scroller = source.closest<HTMLElement>('.gt-scroll')!;
    const id = source.dataset.node!;

    const pointer = e.pointerId;
    const startX = e.clientX,
      startY = e.clientY;
    let x = startX,
      y = startY,
      frame = 0,
      dragging = false;
    let marked: HTMLElement | undefined;
    const displaced = () => Math.hypot(x - startX, y - startY) >= 5;
    const excluded = new Set([id]);
    const hint = board.querySelector<HTMLElement>('.gt-drag-hint')!;
    function paint() {
      frame = 0;
      const r = scroller.getBoundingClientRect();
      if (
        displaced() &&
        x > r.left &&
        x < r.right &&
        y >= r.top &&
        y < r.bottom &&
        scroller.scrollHeight > scroller.clientHeight
      ) {
        const edge = Math.min(42, r.height / 4);
        const delta = Math.max(0, y - r.bottom + edge) - Math.max(0, r.top + edge - y);
        const prev = scroller.scrollTop;
        if (delta) scroller.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) * 0.3);
        if (prev !== scroller.scrollTop) frame = requestAnimationFrame(paint);
      }
      const hit = displaced() ? locate(board, x, y, excluded, id, focusDrop?.hint) : undefined;
      if (marked !== hit?.element && marked) delete marked.dataset.landing;
      marked = hit?.element;
      if (hit) hit.element.dataset.landing = hit.place;
      const preview = displaced() ? timeline.current?.project(id, x, y, false) : undefined;
      const text = preview ?? hit?.hint ?? (displaced() ? '松开取消' : '拖动整棵子树');
      if (hint.textContent !== text) hint.textContent = text;
      hint.style.left = Math.max(8, Math.min(innerWidth - hint.offsetWidth - 8, x + 14)) + 'px';
      hint.style.top = (y > innerHeight - 62 ? y - 42 : y + 18) + 'px';
    }
    function preventPan(event: TouchEvent) {
      if (dragging && event.cancelable) event.preventDefault();
    }
    function start() {
      if (dragging) return;
      if (!board.isConnected || !source.isConnected) {
        cancel();
        return;
      }
      dragging = true;
      suppressClick.current = true;
      board.setPointerCapture(pointer);
      for (const t of tasks) if (t.parentId && excluded.has(t.parentId)) excluded.add(t.id);
      board.classList.add('dragging');
      source.dataset.moving = 'true';
      frame = requestAnimationFrame(paint);
    }
    function track(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      x = event.clientX;
      y = event.clientY;
      if (!dragging) {
        if (!displaced()) return;
        if (touch && !grip) {
          cancel();
          return;
        }
        start();
        return;
      }
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function finish(event: PointerEvent) {
      if (pointer !== event.pointerId) return;
      const hit =
        dragging && Math.hypot(event.clientX - startX, event.clientY - startY) >= 5 && source.isConnected
          ? locate(board, event.clientX, event.clientY, excluded, id, focusDrop?.hint)
          : undefined;
      if (
        dragging &&
        !hit &&
        source.isConnected &&
        Math.hypot(event.clientX - startX, event.clientY - startY) >= 5
      )
        timeline.current?.project(id, event.clientX, event.clientY, true);
      const dropFocus = hit?.place === 'focus';
      cancel();
      if (dropFocus) focusDrop?.drop(id);
      else if (hit && hit.place !== 'focus') submit({ type: 'tree', op: 'move', id, place: hit.place, target: hit.target });
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        cancel();
      }
    }
    function lost(event: PointerEvent) {
      if (event.pointerId === pointer && (event.type === 'pointercancel' || event.target === board)) cancel();
    }
    function cancel() {
      if (touch) window.removeEventListener('touchmove', preventPan, true);
      timeline.current?.clear();
      stop.current = null;
      window.removeEventListener('pointermove', track, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', lost, true);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancel);
      board.removeEventListener('lostpointercapture', lost);
      cancelAnimationFrame(frame);
      if (board.hasPointerCapture(pointer)) board.releasePointerCapture(pointer);
      if (marked) delete marked.dataset.landing;
      delete source.dataset.moving;
      board.classList.remove('dragging');
      hint.textContent = '';
    }
    if (touch) window.addEventListener('touchmove', preventPan, { capture: true, passive: false });
    stop.current = cancel;
    window.addEventListener('pointermove', track, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', lost, true);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    board.addEventListener('lostpointercapture', lost);
  }

  function guardClick(e: React.MouseEvent<HTMLElement>) {
    if (!suppressClick.current || e.detail === 0) return;
    suppressClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  }
  return { beginDrag, guardClick };
}
