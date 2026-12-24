import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import { toastDuration } from '../engine/toasts';
import type { VerdictToastItem } from '../types';

interface VerdictToastProps {
  toasts: VerdictToastItem[];
  onDismiss: (id: string) => void;
}

function ToastItem({
  item,
  onDismiss,
}: {
  item: VerdictToastItem;
  onDismiss: (id: string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const remainingRef = useRef(toastDuration(item));
  const startedAtRef = useRef(0);

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => onDismiss(item.id), remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, item.id, onDismiss]);

  const toneIcon =
    item.tone === 'crimson' ? (
      <ShieldAlert size={15} />
    ) : item.tone === 'amber' ? (
      <AlertTriangle size={15} />
    ) : item.tone === 'slate' ? (
      <Info size={15} />
    ) : (
      <CheckCircle2 size={15} />
    );

  return (
    <div
      className={`verdict-pill tone-${item.tone}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <span className="verdict-pill-icon" aria-hidden="true">
        {toneIcon}
      </span>
      <span className="verdict-pill-text">
        <span className="verdict-pill-title">{item.title}</span>
        {item.detail && <span className="verdict-pill-detail">· {item.detail}</span>}
      </span>
      {item.undo && (
        <button
          type="button"
          className="verdict-pill-action"
          onClick={() => {
            item.undo?.();
            onDismiss(item.id);
          }}
        >
          撤销
        </button>
      )}
      <button
        type="button"
        className="verdict-pill-close"
        aria-label="关闭提示"
        title="关闭提示"
        onClick={() => onDismiss(item.id)}
      >
        <X size={14} />
      </button>
    </div>
  );
}

export function VerdictToast({ toasts, onDismiss }: VerdictToastProps) {
  return (
    <div className="toast-pill-anchor" role="status" aria-live="polite">
      {toasts.map((item) => (
        <ToastItem key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
