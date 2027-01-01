import { describe, expect, it, vi } from 'vitest';
import type { DesktopNavigation, OrbTransitionEvent, VigilDesktopApi } from '../types';
import type { LauncherControl } from './launcher';
import {
  createDevHostAdapter,
  createElectronHostAdapter,
  createWebHostAdapter,
  resolveDesktopHostAdapter,
  subscribeDesktopHost,
  type DevHostBridgeLike,
} from './desktopHostAdapter';

function createMockElectronApi() {
  const navListeners = new Set<(nav: DesktopNavigation) => void>();
  const ctrlListeners = new Set<(action: LauncherControl) => void>();
  const transListeners = new Set<(evt: OrbTransitionEvent) => void>();

  const setTheme = vi.fn(async () => {});
  const minimizeOrb = vi.fn(async () => {});

  const api = {
    isDesktop: true,
    onNavigate: vi.fn((cb: (nav: DesktopNavigation) => void) => {
      navListeners.add(cb);
      return () => navListeners.delete(cb);
    }),
    onOrbControl: vi.fn((cb: (action: LauncherControl) => void) => {
      ctrlListeners.add(cb);
      return () => ctrlListeners.delete(cb);
    }),
    onOrbTransition: vi.fn((cb: (evt: OrbTransitionEvent) => void) => {
      transListeners.add(cb);
      return () => transListeners.delete(cb);
    }),
    setTheme,
    minimizeOrb,
  } as unknown as VigilDesktopApi;

  return {
    api,
    setTheme,
    minimizeOrb,
    emitNavigate: (nav: DesktopNavigation) => navListeners.forEach((fn) => fn(nav)),
    emitControl: (action: LauncherControl) => ctrlListeners.forEach((fn) => fn(action)),
    emitTransition: (evt: OrbTransitionEvent) => transListeners.forEach((fn) => fn(evt)),
    counts: () => ({
      nav: navListeners.size,
      ctrl: ctrlListeners.size,
      trans: transListeners.size,
    }),
  };
}

function createMockDevBridge() {
  const navListeners = new Set<(nav: DesktopNavigation) => void>();
  const ctrlListeners = new Set<(action: LauncherControl) => void>();
  const transListeners = new Set<(evt: OrbTransitionEvent) => void>();

  const requestMinimize = vi.fn();
  const emitAppChanges = vi.fn();

  const bridge: DevHostBridgeLike = {
    onNavigate: vi.fn((fn) => {
      navListeners.add(fn);
      return () => navListeners.delete(fn);
    }),
    onOrbControl: vi.fn((fn) => {
      ctrlListeners.add(fn);
      return () => ctrlListeners.delete(fn);
    }),
    onOrbTransition: vi.fn((fn) => {
      transListeners.add(fn);
      return () => transListeners.delete(fn);
    }),
    requestMinimize,
    emitAppChanges,
  };

  return {
    bridge,
    requestMinimize,
    emitAppChanges,
    emitNavigate: (nav: DesktopNavigation) => navListeners.forEach((fn) => fn(nav)),
    emitControl: (action: LauncherControl) => ctrlListeners.forEach((fn) => fn(action)),
    emitTransition: (evt: OrbTransitionEvent) => transListeners.forEach((fn) => fn(evt)),
    counts: () => ({
      nav: navListeners.size,
      ctrl: ctrlListeners.size,
      trans: transListeners.size,
    }),
  };
}

describe('DesktopHostAdapter', () => {
  const fullNavigationPayload: DesktopNavigation = {
    tab: 'guardian',
    targetApp: 'bilibili',
    recordKey: 'rec-42',
    prefillDraft: '我想申请 15 分钟查资料',
    openEmergency: true,
    rulesCategory: 2,
    openUpdates: true,
    openAppChangesModal: true,
    settingsTab: 'companion',
    fromThought: true,
    thoughtId: 'thought-1',
  };

  const transitionPayload: OrbTransitionEvent = {
    phase: 'emerge',
    dx: 120,
    dy: -40,
    originX: 80,
    originY: 45,
  };

  it('maintains complete navigation/control/transition parity between Electron and Dev adapters including prefillDraft', () => {
    const electron = createMockElectronApi();
    const dev = createMockDevBridge();

    const electronAdapter = createElectronHostAdapter(electron.api);
    const devAdapter = createDevHostAdapter(dev.bridge);

    expect(electronAdapter.kind).toBe('electron');
    expect(devAdapter.kind).toBe('dev');

    const electronNav = vi.fn();
    const electronCtrl = vi.fn();
    const electronTrans = vi.fn();
    const devNav = vi.fn();
    const devCtrl = vi.fn();
    const devTrans = vi.fn();

    const unsubElectron = subscribeDesktopHost(electronAdapter, {
      onNavigate: electronNav,
      onOrbControl: electronCtrl,
      onOrbTransition: electronTrans,
    });
    const unsubDev = subscribeDesktopHost(devAdapter, {
      onNavigate: devNav,
      onOrbControl: devCtrl,
      onOrbTransition: devTrans,
    });

    electron.emitNavigate(fullNavigationPayload);
    dev.emitNavigate(fullNavigationPayload);
    expect(electronNav).toHaveBeenCalledWith(fullNavigationPayload);
    expect(devNav).toHaveBeenCalledWith(fullNavigationPayload);
    expect(devNav.mock.calls[0][0].prefillDraft).toBe('我想申请 15 分钟查资料');

    electron.emitControl('later');
    dev.emitControl('later');
    expect(electronCtrl).toHaveBeenCalledWith('later');
    expect(devCtrl).toHaveBeenCalledWith('later');

    electron.emitTransition(transitionPayload);
    dev.emitTransition(transitionPayload);
    expect(electronTrans).toHaveBeenCalledWith(transitionPayload);
    expect(devTrans).toHaveBeenCalledWith(transitionPayload);

    // Cleanup on unmount removes all listeners cleanly.
    expect(electron.counts()).toEqual({ nav: 1, ctrl: 1, trans: 1 });
    expect(dev.counts()).toEqual({ nav: 1, ctrl: 1, trans: 1 });

    unsubElectron();
    unsubDev();

    expect(electron.counts()).toEqual({ nav: 0, ctrl: 0, trans: 0 });
    expect(dev.counts()).toEqual({ nav: 0, ctrl: 0, trans: 0 });
  });

  it('delegates imperative actions appropriately per host kind', () => {
    const electron = createMockElectronApi();
    const dev = createMockDevBridge();

    const electronAdapter = createElectronHostAdapter(electron.api);
    const devAdapter = createDevHostAdapter(dev.bridge);
    const webAdapter = createWebHostAdapter();

    electronAdapter.setTheme('night');
    electronAdapter.minimizeOrb('background');
    electronAdapter.clearAppChangesPreview();
    expect(electron.setTheme).toHaveBeenCalledWith('night');
    expect(electron.minimizeOrb).toHaveBeenCalledWith('background');

    devAdapter.setTheme('night');
    devAdapter.minimizeOrb('background');
    devAdapter.clearAppChangesPreview();
    expect(dev.requestMinimize).toHaveBeenCalledWith('background');
    expect(dev.emitAppChanges).toHaveBeenCalledWith([]);

    expect(webAdapter.kind).toBe('web');
    expect(() => {
      const unsub = subscribeDesktopHost(webAdapter, {
        onNavigate: () => {},
        onOrbControl: () => {},
        onOrbTransition: () => {},
      });
      webAdapter.setTheme('day');
      webAdapter.minimizeOrb();
      webAdapter.clearAppChangesPreview();
      unsub();
    }).not.toThrow();
  });

  it('resolves adapters with strict priority: Electron > Dev > Web', () => {
    const electron = createMockElectronApi();
    const dev = createMockDevBridge();

    expect(resolveDesktopHostAdapter(electron.api, dev.bridge).kind).toBe('electron');
    expect(resolveDesktopHostAdapter(null, dev.bridge).kind).toBe('dev');
    expect(resolveDesktopHostAdapter(null, null).kind).toBe('web');
  });
});
