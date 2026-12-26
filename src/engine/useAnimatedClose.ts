import { PANEL_EXIT_MS, prefersReducedMotion } from './motion';
import { useCallback, useEffect, useState, type MutableRefObject } from 'react';

export function useAnimatedClose(
  timerRef: MutableRefObject<number | null>,
  durationMs = PANEL_EXIT_MS,
) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);

  const openNow = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setClosing(false);
    setOpen(true);
  }, [timerRef]);

  const closeImmediate = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setClosing(false);
    setOpen(false);
  }, [timerRef]);

  const closeAnimated = useCallback(
    (onBeforeClose?: () => void, onAfterClose?: () => void) => {
      if (!open || closing) return;
      setClosing(true);
      onBeforeClose?.();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setClosing(false);
        setOpen(false);
        onAfterClose?.();
      }, prefersReducedMotion() ? 0 : durationMs);
    },
    [open, closing, timerRef, durationMs],
  );

  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [timerRef]);

  return {
    open,
    setOpen,
    closing,
    setClosing,
    openNow,
    closeImmediate,
    closeAnimated,
  };
}
