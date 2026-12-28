import { PANEL_EXIT_MS, prefersReducedMotion } from './motion';
import { useCallback, useEffect, useState, type MutableRefObject } from 'react';
import type { NavTab } from '../types';

const ALT_TABS: readonly NavTab[] = ['today', 'guardian', 'rules', 'review'];

const BLOCKING_OVERLAY_SELECTOR = [
  'dialog[open]',
  '.modal-backdrop',
  '.drawer-backdrop',
  '.zen-backdrop',
  '.health-popover',
  '.tour-layer',
  '.ag-confirm-pill',
  '.dev-inject-panel',
  '.dev-tray-menu',
  '.dev-event-menu',
].join(', ');

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
}

export function useShellNavigation({
  retractTimerRef,
  shortcutsBlockedRef,
}: {
  retractTimerRef: MutableRefObject<number | null>;
  shortcutsBlockedRef: MutableRefObject<boolean>;
}) {
  const [tab, setTab] = useState<NavTab | null>(null);
  const [retractingTab, setRetractingTab] = useState(false);
  const [orbAbsorbTick, setOrbAbsorbTick] = useState(0);

  const navigateTab = useCallback(
    (next: NavTab | null) => {
      if (retractTimerRef.current !== null) {
        if (next === null) return;
        window.clearTimeout(retractTimerRef.current);
        retractTimerRef.current = null;
      }
      if (next === null && tab !== null && !prefersReducedMotion()) {
        setRetractingTab(true);
        setOrbAbsorbTick((n) => n + 1);
        retractTimerRef.current = window.setTimeout(() => {
          retractTimerRef.current = null;
          setRetractingTab(false);
          setTab(null);
        }, PANEL_EXIT_MS);
        return;
      }
      setRetractingTab(false);
      setTab(next);
    },
    [tab, retractTimerRef],
  );

  useEffect(() => () => {
    if (retractTimerRef.current !== null) {
      window.clearTimeout(retractTimerRef.current);
      retractTimerRef.current = null;
    }
  }, [retractTimerRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shortcutsBlockedRef.current || event.isComposing || event.defaultPrevented) return;
      if (event.key !== 'Escape' && !event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (document.querySelector(BLOCKING_OVERLAY_SELECTOR)) return;

      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        const digit = Number(event.key);
        if (digit >= 1 && digit <= ALT_TABS.length) {
          event.preventDefault();
          navigateTab(ALT_TABS[digit - 1]);
          return;
        }
      }

      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && tab !== null) {
        event.preventDefault();
        navigateTab(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shortcutsBlockedRef, tab, navigateTab]);

  return {
    tab,
    setTab,
    retractingTab,
    setRetractingTab,
    orbAbsorbTick,
    setOrbAbsorbTick,
    navigateTab,
  };
}
