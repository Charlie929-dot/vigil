import { useRef, type MouseEvent, type PointerEvent } from 'react';

export function isOutsideDialog(
  rect: { left: number; right: number; top: number; bottom: number },
  x: number,
  y: number,
) {
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

// Native dialog backdrop click: only close when both press and release start outside the card.
export function useDialogBackdrop(onClose: () => void) {
  const pressed = useRef<HTMLDialogElement | null>(null);
  return {
    onPointerDown(event: PointerEvent<HTMLDialogElement>) {
      const rect = event.currentTarget.getBoundingClientRect();
      pressed.current = isOutsideDialog(rect, event.clientX, event.clientY)
        ? event.currentTarget
        : null;
    },
    onClick(event: MouseEvent<HTMLDialogElement>) {
      const startedOutside = pressed.current === event.currentTarget;
      pressed.current = null;
      if (!startedOutside) return;
      if (isOutsideDialog(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)) {
        onClose();
      }
    },
  };
}
