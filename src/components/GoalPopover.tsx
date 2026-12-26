import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function GoalPopover({
  anchor,
  title,
  subtitle,
  close,
  children,
  menu = false,
  wide = false,
}: {
  anchor: HTMLElement;
  title: string;
  subtitle?: string;
  close: () => void;
  children: ReactNode;
  menu?: boolean;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showPopover();
    const place = () => {
      if (!anchor.isConnected || !anchor.getClientRects().length) {
        dismiss.current();
        return;
      }
      const r = anchor.getBoundingClientRect();
      const bottom = Math.min(
        innerHeight,
        anchor.closest('.app-shell')?.getBoundingClientRect().bottom ?? innerHeight,
      );
      const above = r.top - 14,
        below = bottom - r.bottom - 14;
      const up = below < el.scrollHeight + 2 && above > below;
      const room = up ? above : below;
      el.style.maxHeight = Math.max(100, room) + 'px';
      el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, r.right - el.offsetWidth)) + 'px';
      el.style.top = Math.max(8, up ? r.top - 6 - el.offsetHeight : r.bottom + 6) + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(anchor);
    const tourOwned = (target: EventTarget | null) => {
      if (target instanceof Element && target.closest('.tour-layer')) return true;
      if (target === document || target === document.documentElement || target === document.body) {
        return Boolean(document.querySelector('.tour-layer'));
      }
      return false;
    };
    const isBusy = () => Boolean(el.querySelector('[data-popover-busy="true"]'));
    const outside = (e: Event) => {
      // The guided tour card must not dismiss a popover the step is explaining.
      if (tourOwned(e.target) || isBusy()) return;
      if (e.target instanceof Node && !el.contains(e.target) && !anchor.contains(e.target)) dismiss.current();
    };
    const scroll = (e: Event) => {
      if (tourOwned(e.target)) return;
      if (e.target instanceof Node && el.contains(e.target)) return;
      if (menu) {
        dismiss.current();
      } else {
        place();
      }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (isBusy()) return;
        e.preventDefault();
        e.stopPropagation();
        dismiss.current();
        anchor.focus({ preventScroll: true });
        return;
      }
      if (!menu && e.key === 'Tab') {
        const focusables = Array.from(
          el.querySelectorAll<HTMLElement>(
            'button, input, textarea, select, summary, a[href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((node) => !node.matches(':disabled') && node.getClientRects().length > 0);
        if (focusables.length) {
          const idx = focusables.indexOf(document.activeElement as HTMLElement);
          if (idx < 0 || (e.shiftKey ? idx === 0 : idx === focusables.length - 1)) {
            e.preventDefault();
            focusables[e.shiftKey ? focusables.length - 1 : 0]?.focus();
          }
        }
        return;
      }
      if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        const items = Array.from(el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        items[
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? items.length - 1
              : (i + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
        ]?.focus();
      }
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', place);
    const first =
      el.querySelector<HTMLElement>('input,textarea,select') ??
      el.querySelector<HTMLElement>(':scope > :not(header) button:not(:disabled)') ??
      el.querySelector<HTMLElement>('button:not(:disabled)');
    first?.focus({ preventScroll: true });
    if (first instanceof HTMLInputElement && first.type === 'text') first.select();
    return () => {
      const shouldRestore = el.contains(document.activeElement) || document.activeElement === document.body;
      observer.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', place);
      if (el.matches(':popover-open')) el.hidePopover();
      if (shouldRestore && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor, menu]);
  return (
    <div
      ref={ref}
      popover="manual"
      role={menu ? 'group' : 'dialog'}
      aria-label={title}
      className={'gt-popup' + (menu ? ' gt-menu' : '') + (wide ? ' gt-popup-wide' : '')}
    >
      {!menu && (
        <header>
          <strong>{title}</strong>
          <span title={subtitle}>{subtitle}</span>
          <button aria-label="关闭" onClick={close}>
            <X size={15} />
          </button>
        </header>
      )}
      {children}
    </div>
  );
}
