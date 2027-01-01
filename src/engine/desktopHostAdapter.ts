import { useEffect } from 'react';
import type { DesktopNavigation, OrbTransitionEvent, VigilDesktopApi } from '../types';
import { devDesktopBridge } from './devDesktopBridge';
import type { LauncherControl } from './launcher';

export interface DevHostBridgeLike {
  onNavigate: (fn: (nav: DesktopNavigation) => void) => () => void;
  onOrbControl: (fn: (action: LauncherControl) => void) => () => void;
  onOrbTransition: (fn: (evt: OrbTransitionEvent) => void) => () => void;
  requestMinimize: (reason?: 'background') => void;
  emitAppChanges: (events: []) => void;
}

export interface DesktopHostAdapter {
  readonly kind: 'electron' | 'dev' | 'web';
  onNavigate(listener: (nav: DesktopNavigation) => void): () => void;
  onOrbControl(listener: (action: LauncherControl) => void): () => void;
  onOrbTransition(listener: (evt: OrbTransitionEvent) => void): () => void;
  setTheme(theme: 'day' | 'night'): void;
  minimizeOrb(reason?: 'background'): void;
  clearAppChangesPreview(): void;
}

export interface DesktopHostHandlers {
  onNavigate?: (nav: DesktopNavigation) => void;
  onOrbControl?: (action: LauncherControl) => void;
  onOrbTransition?: (evt: OrbTransitionEvent) => void;
}

const NOOP = () => {};

/**
 * Wraps the Electron preload bridge (`window.vigilDesktop`) behind the unified
 * DesktopHostAdapter contract.
 */
export function createElectronHostAdapter(api: VigilDesktopApi): DesktopHostAdapter {
  return {
    kind: 'electron',
    onNavigate(listener) {
      return api.onNavigate?.(listener) ?? NOOP;
    },
    onOrbControl(listener) {
      return api.onOrbControl?.(listener) ?? NOOP;
    },
    onOrbTransition(listener) {
      return api.onOrbTransition?.(listener) ?? NOOP;
    },
    setTheme(theme) {
      void api.setTheme?.(theme);
    },
    minimizeOrb(reason) {
      void api.minimizeOrb?.(reason);
    },
    clearAppChangesPreview() {
      // Production Electron receives authoritative app-change state from main process.
    },
  };
}

/**
 * Wraps the dev preview bridge (`devDesktopBridge`) behind the same
 * DesktopHostAdapter contract as Electron so navigation fields (such as
 * `prefillDraft`, `targetApp`, `recordKey`) never drift between environments.
 */
export function createDevHostAdapter(bridge: DevHostBridgeLike): DesktopHostAdapter {
  return {
    kind: 'dev',
    onNavigate(listener) {
      return bridge.onNavigate(listener);
    },
    onOrbControl(listener) {
      return bridge.onOrbControl(listener);
    },
    onOrbTransition(listener) {
      return bridge.onOrbTransition(listener);
    },
    setTheme() {
      // Dev preview syncs theme via documentElement.dataset.theme and LauncherState.
    },
    minimizeOrb(reason) {
      bridge.requestMinimize(reason);
    },
    clearAppChangesPreview() {
      bridge.emitAppChanges([]);
    },
  };
}

/**
 * No-op adapter for plain web builds without Electron or dev preview stage.
 */
export function createWebHostAdapter(): DesktopHostAdapter {
  return {
    kind: 'web',
    onNavigate: () => NOOP,
    onOrbControl: () => NOOP,
    onOrbTransition: () => NOOP,
    setTheme: NOOP,
    minimizeOrb: NOOP,
    clearAppChangesPreview: NOOP,
  };
}

/**
 * Resolves the active host adapter. Prefers Electron when `window.vigilDesktop`
 * exists, falls back to the dev preview bridge in dev browser mode, otherwise
 * returns a safe no-op web adapter.
 */
export function resolveDesktopHostAdapter(
  electronApi: VigilDesktopApi | null | undefined =
    typeof window !== 'undefined' ? window.vigilDesktop : undefined,
  devBridge: DevHostBridgeLike | null | undefined = devDesktopBridge,
): DesktopHostAdapter {
  if (electronApi) return createElectronHostAdapter(electronApi);
  if (devBridge) return createDevHostAdapter(devBridge);
  return createWebHostAdapter();
}

/**
 * Subscribes to all host events in a single pass and returns one cleanup function.
 */
export function subscribeDesktopHost(
  adapter: DesktopHostAdapter,
  handlers: DesktopHostHandlers,
): () => void {
  const unsubs: Array<() => void> = [];
  if (handlers.onNavigate) unsubs.push(adapter.onNavigate(handlers.onNavigate));
  if (handlers.onOrbControl) unsubs.push(adapter.onOrbControl(handlers.onOrbControl));
  if (handlers.onOrbTransition) unsubs.push(adapter.onOrbTransition(handlers.onOrbTransition));
  return () => {
    for (const unsub of unsubs) unsub();
  };
}

/**
 * React hook that binds a single unified subscription to the active DesktopHostAdapter.
 */
export function useDesktopHost(
  adapter: DesktopHostAdapter,
  handlers: DesktopHostHandlers,
): void {
  const { onNavigate, onOrbControl, onOrbTransition } = handlers;
  useEffect(
    () => subscribeDesktopHost(adapter, { onNavigate, onOrbControl, onOrbTransition }),
    [adapter, onNavigate, onOrbControl, onOrbTransition],
  );
}
