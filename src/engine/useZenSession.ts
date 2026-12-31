import { useCallback, useEffect, useRef, useState } from 'react';
import { setZenDnd, setZenWindowLock } from './fullscreen';
import {
  loadZenPreferences,
  saveZenPreferences,
  shouldAutoEnterZen,
  ZEN_AUTO_ENTER_WARNING_SEC,
  type ZenPreferences,
} from './zenMode';

export interface OpenZenOptions {
  pure?: boolean;
  locked?: boolean;
  autoEntered?: boolean;
}

export interface ZenSessionController {
  prefs: ZenPreferences;
  zenOpen: boolean;
  zenLocked: boolean;
  zenLockMode: 'native' | 'in-app';
  zenDndActive: boolean;
  systemDnd: 'idle' | 'pending' | 'active' | 'failed' | 'preview';
  zenAutoEntered: boolean;
  zenInitialPure: boolean;
  autoEnterCountdown: number | null;
  openZen: (opts?: OpenZenOptions) => void;
  closeZen: (force?: boolean) => boolean;
  setZenLocked: (locked: boolean) => void;
  toggleZenDnd: () => void;
  updatePrefs: (patch: Partial<ZenPreferences>) => void;
  cancelAutoEnter: () => void;
  triggerAutoEnterNow: () => void;
}

function isUserActivelyEditing(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  if (active && (active.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') || active.isContentEditable)) {
    return true;
  }
  return Boolean(document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .gt-popup:popover-open, .ag-glass-popover, .health-popover'));
}

export function useZenSession({
  focusing,
  focusRound,
  blocked,
  emergencyActive,
  onBeforeAutoEnter,
}: {
  focusing: boolean;
  focusRound: boolean;
  blocked: boolean;
  emergencyActive: boolean;
  onBeforeAutoEnter: () => void;
}): ZenSessionController {
  const [prefs, setPrefs] = useState<ZenPreferences>(() => loadZenPreferences());
  const [zenOpen, setZenOpen] = useState(false);
  const [zenLocked, setZenLockedState] = useState(false);
  const [zenLockMode, setZenLockMode] = useState<'native' | 'in-app'>('in-app');
  const [zenDndSession, setZenDndSession] = useState<boolean>(() => loadZenPreferences().dnd);
  const [zenAutoEntered, setZenAutoEntered] = useState(false);
  const [zenInitialPure, setZenInitialPure] = useState(false);
  const [autoEnterCountdown, setAutoEnterCountdown] = useState<number | null>(null);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const zenOpenRef = useRef(zenOpen);
  zenOpenRef.current = zenOpen;
  const zenLockedRef = useRef(zenLocked);
  zenLockedRef.current = zenLocked;
  const onBeforeAutoEnterRef = useRef(onBeforeAutoEnter);
  onBeforeAutoEnterRef.current = onBeforeAutoEnter;

  const lastActivityAtRef = useRef<number>(Date.now());
  const lastMouseBumpRef = useRef<number>(0);

  const zenDndActive = zenOpen && zenDndSession;

  const updatePrefs = useCallback((patch: Partial<ZenPreferences>) => {
    setPrefs((prev) => {
      const next = saveZenPreferences({ ...prev, ...patch });
      if (typeof patch.dnd === 'boolean') {
        setZenDndSession(patch.dnd);
      }
      return next;
    });
  }, []);

  const setZenLocked = useCallback((locked: boolean) => {
    setZenLockedState(locked);
    if (!locked) setZenLockMode('in-app');
  }, []);

  const openZen = useCallback((opts?: OpenZenOptions) => {
    const current = prefsRef.current;
    const autoEntered = Boolean(opts?.autoEntered);
    const initialPure = opts?.pure ?? (autoEntered ? current.autoEnterPure : false);
    const initialLock = opts?.locked ?? (autoEntered ? current.autoEnterLock : current.lockOnEnter);
    setAutoEnterCountdown(null);
    setZenAutoEntered(autoEntered);
    setZenInitialPure(initialPure);
    setZenDndSession(current.dnd);
    setZenLockedState(initialLock);
    setZenOpen(true);
  }, []);

  const closeZen = useCallback((force = false): boolean => {
    if (zenLockedRef.current && !force) return false;
    setZenLockedState(false);
    setZenLockMode('in-app');
    setZenAutoEntered(false);
    setZenInitialPure(false);
    setZenOpen(false);
    lastActivityAtRef.current = Date.now();
    return true;
  }, []);

  useEffect(() => window.vigilDesktop?.onZenLeave?.(() => {
    if (zenOpenRef.current) closeZen();
  }), [closeZen]);

  const toggleZenDnd = useCallback(() => {
    setZenDndSession((prev) => {
      const next = !prev;
      setPrefs((cur) => saveZenPreferences({ ...cur, dnd: next }));
      return next;
    });
  }, []);

  const cancelAutoEnter = useCallback(() => {
    lastActivityAtRef.current = Date.now();
    setAutoEnterCountdown(null);
  }, []);

  const triggerAutoEnterNow = useCallback(() => {
    const current = prefsRef.current;
    onBeforeAutoEnterRef.current();
    openZen({
      pure: current.autoEnterPure,
      locked: current.autoEnterLock,
      autoEntered: true,
    });
  }, [openZen]);

  // Sync desktop native lock state and guarantee cleanup on unmount.
  useEffect(() => {
    let alive = true;
    const activeLock = zenOpen && zenLocked;
    void setZenWindowLock(activeLock).then((mode) => {
      if (alive) setZenLockMode(activeLock ? mode : 'in-app');
    });
    return () => {
      alive = false;
    };
  }, [zenOpen, zenLocked]);

  useEffect(() => () => {
    void setZenWindowLock(false);
    void setZenDnd(false);
  }, []);

  const [systemDnd, setSystemDnd] = useState<ZenSessionController['systemDnd']>('idle');
  const requestSystem = zenDndActive && focusRound;
  useEffect(() => {
    let alive = true;
    setSystemDnd(!requestSystem ? 'idle' : window.vigilDesktop ? 'pending' : 'preview');
    void setZenDnd(zenDndActive, requestSystem).then(ok => {
      if (alive && requestSystem && window.vigilDesktop) setSystemDnd(ok ? 'active' : 'failed');
    });
    return () => { alive = false; };
  }, [zenDndActive, requestSystem]);

  // Never trap the user when an emergency becomes active or when an active focus session finishes.
  const prevFocusingForLockRef = useRef(focusing);
  useEffect(() => {
    const focusJustEnded = prevFocusingForLockRef.current && !focusing;
    prevFocusingForLockRef.current = focusing;
    if (!zenLocked) return;
    if (emergencyActive || focusJustEnded) {
      setZenLockedState(false);
      setZenLockMode('in-app');
    }
  }, [zenLocked, emergencyActive, focusing]);

  // Reset idle baseline when focus starts or when exiting Zen.
  const prevFocusingRef = useRef(focusing);
  useEffect(() => {
    if (focusing && !prevFocusingRef.current) {
      lastActivityAtRef.current = Date.now();
      setAutoEnterCountdown(null);
    }
    if (!focusing) {
      setAutoEnterCountdown(null);
    }
    prevFocusingRef.current = focusing;
  }, [focusing]);

  // Track user interaction inside the app so auto-enter behaves like focus sleep/screensaver.
  useEffect(() => {
    const canAuto = shouldAutoEnterZen({
      autoEnter: prefs.autoEnter,
      focusing,
      zenOpen,
      blocked,
    });
    if (!canAuto) {
      setAutoEnterCountdown(null);
      return;
    }

    const markActivity = () => {
      lastActivityAtRef.current = Date.now();
      setAutoEnterCountdown((prev) => (prev !== null ? null : prev));
    };
    const onMouseMove = () => {
      const now = Date.now();
      if (now - lastMouseBumpRef.current < 1500) return;
      lastMouseBumpRef.current = now;
      markActivity();
    };

    window.addEventListener('focus', markActivity);
    window.addEventListener('pointerdown', markActivity, true);
    window.addEventListener('keydown', markActivity, true);
    window.addEventListener('wheel', markActivity, { passive: true, capture: true });
    window.addEventListener('mousemove', onMouseMove, { passive: true });

    const interval = window.setInterval(() => {
      if (zenOpenRef.current) return;
      const now = Date.now();
      if (!document.hasFocus() || isUserActivelyEditing()) {
        lastActivityAtRef.current = now;
        setAutoEnterCountdown(null);
        return;
      }
      const idleSec = Math.floor((now - lastActivityAtRef.current) / 1000);
      const remaining = prefsRef.current.autoEnterDelaySec - idleSec;
      if (remaining <= 0) {
        setAutoEnterCountdown(null);
        onBeforeAutoEnterRef.current();
        openZen({
          pure: prefsRef.current.autoEnterPure,
          locked: prefsRef.current.autoEnterLock,
          autoEntered: true,
        });
      } else if (remaining <= ZEN_AUTO_ENTER_WARNING_SEC) {
        setAutoEnterCountdown(remaining);
      } else {
        setAutoEnterCountdown((prev) => (prev !== null ? null : prev));
      }
    }, 1000);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', markActivity);
      window.removeEventListener('pointerdown', markActivity, true);
      window.removeEventListener('keydown', markActivity, true);
      window.removeEventListener('wheel', markActivity, true);
      window.removeEventListener('mousemove', onMouseMove);
    };
  }, [prefs.autoEnter, focusing, zenOpen, blocked, openZen]);

  return {
    prefs,
    zenOpen,
    zenLocked,
    zenLockMode,
    zenDndActive,
    systemDnd,
    zenAutoEntered,
    zenInitialPure,
    autoEnterCountdown,
    openZen,
    closeZen,
    setZenLocked,
    toggleZenDnd,
    updatePrefs,
    cancelAutoEnter,
    triggerAutoEnterNow,
  };
}
