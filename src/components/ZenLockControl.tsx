import { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, LockOpen } from 'lucide-react';
import { ZEN_UNLOCK_HOLD_MS } from '../engine/zenMode';

interface ZenLockControlProps {
  locked: boolean;
  lockMode: 'native' | 'in-app';
  pulseKey: number;
  onLock: () => void;
  onUnlock: () => void;
}

export function ZenLockControl({
  locked,
  lockMode,
  pulseKey,
  onLock,
  onUnlock,
}: ZenLockControlProps) {
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number>(0);
  const onUnlockRef = useRef(onUnlock);
  onUnlockRef.current = onUnlock;

  useEffect(() => {
    if (!locked || pulseKey <= 0) return;
    setPulsing(true);
    const id = window.setTimeout(() => setPulsing(false), 380);
    return () => window.clearTimeout(id);
  }, [locked, pulseKey]);

  const stopHold = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setHolding(false);
    setProgress(0);
  }, []);

  useEffect(() => {
    if (!locked) stopHold();
  }, [locked, stopHold]);

  useEffect(() => () => stopHold(), [stopHold]);

  const startHold = useCallback(() => {
    if (!locked || rafRef.current !== null) return;
    startRef.current = performance.now();
    setHolding(true);
    setProgress(0);
    const step = (now: number) => {
      const ratio = Math.min(1, (now - startRef.current) / ZEN_UNLOCK_HOLD_MS);
      setProgress(ratio);
      if (ratio >= 1) {
        rafRef.current = null;
        setHolding(false);
        setProgress(0);
        onUnlockRef.current();
        return;
      }
      rafRef.current = window.requestAnimationFrame(step);
    };
    rafRef.current = window.requestAnimationFrame(step);
  }, [locked]);

  // Do not reuse the captured unlock target for the click generated on release.
  if (!locked) {
    return (
      <button
        type="button"
        className="ag-tool-btn"
        data-tour="zen-lock-btn"
        aria-pressed="false"
        key="lock"
        onClick={onLock}
        title="锁定全屏（禁止切换页面）"
        aria-label="锁定全屏"
      >
        <LockOpen size={16} />
      </button>
    );
  }

  return (
    <button
      type="button"
      key="unlock"
      className={`ag-lock-pill${holding ? ' is-holding' : ''}${pulsing ? ' is-pulsed' : ''}`}
      data-tour="zen-lock-btn"
      aria-pressed="true"
      aria-label="全屏已锁定，长按 1.8 秒解锁"
      title={
        lockMode === 'native'
          ? '全屏已锁定置顶 · 长按 1.8 秒解除锁定'
          : '全屏已锁定 · 长按 1.8 秒解除锁定'
      }
      style={{ '--unlock-progress': `${Math.round(progress * 100)}%` } as React.CSSProperties}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        startHold();
      }}
      onPointerUp={stopHold}
      onPointerCancel={stopHold}
      onLostPointerCapture={stopHold}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          stopHold();
        }
      }}
      onBlur={stopHold}
    >
      <span className="ag-lock-pill-fill" aria-hidden="true" />
      <Lock size={14} aria-hidden="true" />
      <span>{holding ? '继续按住解锁…' : '已锁定 · 长按解锁'}</span>
    </button>
  );
}
