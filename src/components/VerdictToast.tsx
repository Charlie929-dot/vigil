import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import { resumeToastRemaining, TOAST_EXIT_MS, toastDuration } from '../engine/toasts';
import type { VerdictToastItem } from '../types';

export type NotifyToast = (
  tone: VerdictToastItem['tone'],
  title: string,
  detail?: string,
  undo?: () => void,
) => void;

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
  const totalMs = toastDuration(item);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [exiting, setExiting] = useState(false);
  const paused = hovered || focused;
  const remainingRef = useRef(totalMs);
  const startedAtRef = useRef(0);
  const wasPausedRef = useRef(false);
  const exitTimerRef = useRef<number | null>(null);

  const beginExit = useCallback(() => {
    if (exitTimerRef.current !== null) return;
    setExiting(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onDismiss(item.id);
    }, TOAST_EXIT_MS);
  }, [item.id, onDismiss]);

  useEffect(() => () => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (exiting) return;
    if (paused) {
      wasPausedRef.current = true;
      return;
    }
    if (wasPausedRef.current) {
      remainingRef.current = resumeToastRemaining(remainingRef.current, Boolean(item.undo));
      wasPausedRef.current = false;
    }
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => beginExit(), remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, exiting, item.undo, beginExit]);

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
      className={`verdict-pill tone-${item.tone}${paused ? ' is-paused' : ''}${exiting ? ' is-exiting' : ''}`}
      role={item.tone === 'crimson' ? 'alert' : undefined}
      style={{ '--toast-duration': `${totalMs}ms` } as CSSProperties}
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
      <span className="verdict-pill-actions">
        {item.undo && (
          <button
            type="button"
            className="verdict-pill-action"
            onClick={() => {
              item.undo?.();
              beginExit();
            }} data-tool="command"
          >
            撤销
          </button>
        )}
        <button
          type="button"
          className="verdict-pill-close"
          aria-label="关闭提示"
          title="关闭提示"
          onClick={beginExit} data-tool="command"
        >
          <X size={13} />
        </button>
      </span>
      <span className="verdict-pill-progress" aria-hidden="true" />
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
