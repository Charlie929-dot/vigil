import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { modalFocus } from './modalFocus';
import { shouldDismissModalOnEscape } from '../engine/modalPolicy';

// Only the topmost mounted dialog handles Escape, including portals and stacked overlays.
const stack: string[] = [];
let savedBodyOverflow: string | null = null;

export function ModalLayer({
  children,
  onClose,
  canClose = true,
  closing = false,
  portal = false,
  className = 'modal-backdrop',
  label,
  labelledBy,
}: {
  children: ReactNode;
  onClose: () => void;
  canClose?: boolean;
  closing?: boolean;
  portal?: boolean;
  className?: string;
  label?: string;
  labelledBy?: string;
}) {
  const id = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const canCloseRef = useRef(canClose);
  canCloseRef.current = canClose;
  const pressedBackdropRef = useRef(false);

  useEffect(() => {
    if (stack.length === 0 && typeof document !== 'undefined' && document.body) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    stack.push(id);
    return () => {
      const index = stack.lastIndexOf(id);
      if (index >= 0) stack.splice(index, 1);
      if (stack.length === 0 && typeof document !== 'undefined' && document.body && savedBodyOverflow !== null) {
        document.body.style.overflow = savedBodyOverflow;
        savedBodyOverflow = null;
      }
    };
  }, [id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!shouldDismissModalOnEscape({
        key: event.key,
        isComposing: event.isComposing,
        defaultPrevented: event.defaultPrevented,
        isTopmost: stack[stack.length - 1] === id,
        nativeDialogOpen: Boolean(document.querySelector('dialog[open]')),
        canClose: canCloseRef.current,
      })) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [id]);

  const layer = (
    <div
      ref={modalFocus}
      className={`${className}${closing ? ' is-retracting' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      aria-labelledby={labelledBy}
      inert={closing || undefined}
      onPointerDown={(event) => {
        event.stopPropagation();
        pressedBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const pressedBackdrop = pressedBackdropRef.current;
        pressedBackdropRef.current = false;
        if (pressedBackdrop && event.target === event.currentTarget && canCloseRef.current) {
          closeRef.current();
        }
      }} data-tool="command"
    >
      {children}
    </div>
  );
  return portal ? createPortal(layer, document.body) : layer;
}
