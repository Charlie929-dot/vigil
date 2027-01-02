import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createFocusStudyPolicy, serializeAgentLockConfig } from '../server/policy.js';
import { serializeMcpConfigPayload } from '../src/engine/policy';
import { createIpcRegistrar } from './ipcContract';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel: string) => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');

function listElectronSourceFiles(predicate: (name: string) => boolean): string[] {
  return fs
    .readdirSync(path.join(ROOT_DIR, 'electron'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && predicate(entry.name))
    .map((entry) => `electron/${entry.name}`)
    .sort();
}

const PRELOAD_FILES = listElectronSourceFiles((name) => /preload\.ts$/i.test(name));
const MAIN_IPC_FILES = listElectronSourceFiles((name) => !/preload\.ts$/i.test(name));

function extractChannels(src: string, regex: RegExp): string[] {
  const out = new Set<string>();
  for (const match of src.matchAll(regex)) {
    if (match[1]) out.add(match[1]);
  }
  return [...out].sort();
}

function extractInterfaceKeys(src: string, interfaceName: string): string[] {
  const start = src.indexOf(`export interface ${interfaceName}`);
  expect(start, `Missing interface ${interfaceName}`).toBeGreaterThanOrEqual(0);
  const openBrace = src.indexOf('{', start);
  let depth = 0;
  let end = openBrace;
  for (let i = openBrace; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = src.slice(openBrace + 1, end);
  const keys = new Set<string>();
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^\s{2}([a-zA-Z0-9_]+)\??\s*[:(]/);
    if (match) keys.add(match[1]);
  }
  return [...keys].sort();
}

/**
 * Closed-world role classification for VigilDesktopApi methods that are NOT implemented
 * directly on createDevSimClient (src/engine/devDesktopSim.ts).
 * Any new method added to VigilDesktopApi MUST either be implemented in createDevSimClient
 * or classified here; otherwise this test fails immediately.
 */
const DESKTOP_API_NON_SIM_ROLES: Record<
  string,
  'desktop_window_or_orb' | 'overlay_or_toast_window' | 'native_updater_or_system'
> = {
  // Desktop window / orb / zen / subscription plumbing
  setOrbState: 'desktop_window_or_orb',
  confirmLauncherLook: 'desktop_window_or_orb',
  onOrbControl: 'desktop_window_or_orb',
  onOrbTransition: 'desktop_window_or_orb',
  setOrbPassThrough: 'desktop_window_or_orb',
  minimizeOrb: 'desktop_window_or_orb',
  setFullScreen: 'desktop_window_or_orb',
  confirmFullscreenPaint: 'desktop_window_or_orb',
  setZenLock: 'desktop_window_or_orb',
  setZenMemoInput: 'desktop_window_or_orb',
  setZenDnd: 'desktop_window_or_orb',
  setTheme: 'desktop_window_or_orb',
  onZenLeave: 'desktop_window_or_orb',
  onFullScreenChange: 'desktop_window_or_orb',
  openExtensionPage: 'desktop_window_or_orb',
  onSnapshot: 'desktop_window_or_orb',
  onStatus: 'desktop_window_or_orb',
  onVisitedApp: 'desktop_window_or_orb',
  onNavigate: 'desktop_window_or_orb',

  // Native overlay / shield / warning / app-change toast windows
  shieldRequest: 'overlay_or_toast_window',
  shieldAction: 'overlay_or_toast_window',
  onShieldData: 'overlay_or_toast_window',
  onWarningData: 'overlay_or_toast_window',
  onWarningFold: 'overlay_or_toast_window',
  resizeWarning: 'overlay_or_toast_window',
  onAppChangeToastData: 'overlay_or_toast_window',
  appChangeToastAction: 'overlay_or_toast_window',
  resizeAppChangeToast: 'overlay_or_toast_window',
  setAppChangeToastHover: 'overlay_or_toast_window',

  // Native Windows watchdog, clean uninstall, auto-updater, signed theme pack
  installWatchdog: 'native_updater_or_system',
  uninstallClean: 'native_updater_or_system',
  getUpdateState: 'native_updater_or_system',
  checkForUpdates: 'native_updater_or_system',
  downloadUpdate: 'native_updater_or_system',
  cancelUpdateDownload: 'native_updater_or_system',
  openUpdateDownload: 'native_updater_or_system',
  installUpdate: 'native_updater_or_system',
  dismissUpdateCompleted: 'native_updater_or_system',
  onUpdateState: 'native_updater_or_system',
  getThemePack: 'native_updater_or_system',
  refreshThemePack: 'native_updater_or_system',
};

describe('closed-world Electron IPC, Preload, DevSim and Policy contracts', () => {
  it('reconciles every preload invoke/send/on channel 1:1 with Electron main process handlers/emitters', () => {
    const preloadSrc = PRELOAD_FILES.map(readRepo).join('\n');
    const mainSrc = MAIN_IPC_FILES.map(readRepo).join('\n');

    const invoked = extractChannels(preloadSrc, /(?:ipcRenderer\.invoke|guardianInvoke|invokeClean)\(\s*['"]([^'"]+)['"]/g);
    const handled = extractChannels(mainSrc, /(?:ipcMain\.handle|handleAuthorized|ipc\.handle)\(\s*['"]([^'"]+)['"]/g);
    expect(invoked.filter((c) => !handled.includes(c)), 'Preload invokes unhandled IPC channel(s)').toEqual([]);
    expect(handled.filter((c) => !invoked.includes(c)), 'Main handles unused IPC channel(s)').toEqual([]);

    const sent = extractChannels(preloadSrc, /(?:ipcRenderer\.send|sendTyped)\(\s*['"]([^'"]+)['"]/g);
    const listenedMain = extractChannels(mainSrc, /(?:ipcMain\.on|onAuthorized|ipc\.on)\(\s*['"]([^'"]+)['"]/g);
    expect(sent.filter((c) => !listenedMain.includes(c)), 'Preload sends unhandled one-way IPC channel(s)').toEqual([]);
    expect(listenedMain.filter((c) => !sent.includes(c)), 'Main listens to unused one-way IPC channel(s)').toEqual([]);

    const listenedRenderer = extractChannels(
      preloadSrc,
      /(?:ipcRenderer\.(?:on|once)|subscribe(?:<[^>]+>)?|bufferedOverlay(?:<[^>]+>)?|bufferedChannel(?:<[^>]+>)?)\(\s*['"]([^'"]+)['"]/g,
    );
    const emittedMain = extractChannels(mainSrc, /\.webContents\.send\(\s*['"]([^'"]+)['"]/g);
    expect(
      listenedRenderer.filter((c) => !emittedMain.includes(c)),
      'Preload listens to IPC event(s) never emitted by main',
    ).toEqual([]);
    expect(
      emittedMain.filter((c) => !listenedRenderer.includes(c)),
      'Main emits IPC event(s) never listened to by any preload',
    ).toEqual([]);
  });

  it('keeps preload.ts exposed methods synced with VigilDesktopApi and forwards recordKey in shieldAction', () => {
    const preloadSrc = readRepo('electron/preload.ts');
    const overlaySrc = readRepo('electron/overlayPreload.ts');
    const typesSrc = readRepo('src/types.ts');

    const apiStart = preloadSrc.indexOf('const api = {');
    expect(apiStart).toBeGreaterThanOrEqual(0);
    const apiEnd = preloadSrc.indexOf('\n};', apiStart);
    expect(apiEnd).toBeGreaterThan(apiStart);
    const exposeBody = preloadSrc.slice(apiStart, apiEnd);
    const preloadMethods = new Set<string>();
    for (const match of exposeBody.matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*(?::|\()/gm)) {
      preloadMethods.add(match[1]);
    }

    const desktopApiKeys = new Set([
      ...extractInterfaceKeys(typesSrc, 'VigilDesktopApi'),
      ...extractInterfaceKeys(readRepo('src/goalAttachments.ts'), 'AttachmentAPI'),
    ]);
    const undeclared = [...preloadMethods].filter((m) => !desktopApiKeys.has(m)).sort();
    expect(undeclared, `electron/preload.ts exposes method(s) missing from VigilDesktopApi: ${undeclared.join(', ')}`).toEqual([]);

    expect(preloadSrc).toMatch(/shieldAction:[\s\S]{0,220}recordKey[\s\S]{0,120}'vigil:shield-action',\s*\{\s*action,\s*targetName,\s*recordKey\s*\}/);
    expect(overlaySrc).toMatch(/shieldAction:[\s\S]{0,220}recordKey[\s\S]{0,120}'vigil:shield-action',\s*\{\s*action,\s*targetName,\s*recordKey\s*\}/);
  });

  it('declares drop-goal-attachment IPC arity including optional attachment scope', () => {
    const contract = readRepo('electron/ipcContract.ts');
    expect(contract).toMatch(
      /import type \{ AttachmentRequest, AttachmentScope \} from '\.\.\/src\/goalAttachments'/,
    );
    expect(contract).toMatch(
      /'vigil:drop-goal-attachment': \{ args: \[goalId: string, file: string, scope\?: AttachmentScope\]; result: unknown \}/,
    );
    expect(readRepo('electron/preload.ts')).toMatch(
      /invokeClean\('vigil:drop-goal-attachment',\s*goalId,\s*filePath,\s*scope\)/,
    );
    expect(readRepo('electron/main.ts')).toMatch(
      /ipc\.handle\('vigil:drop-goal-attachment',\s*\(_e,\s*goalId,\s*file,\s*scope\)/,
    );
  });

  it('classifies every VigilDesktopApi method against createDevSimClient with zero unknown or stale entries', () => {
    const typesSrc = readRepo('src/types.ts');
    const simSrc = readRepo('src/engine/devDesktopSim.ts');
    const apiKeys = extractInterfaceKeys(typesSrc, 'VigilDesktopApi');

    const simStart = simSrc.indexOf('export function createDevSimClient');
    const simReturnStart = simSrc.indexOf('return {', simStart);
    expect(simReturnStart).toBeGreaterThan(simStart);
    const simBody = simSrc.slice(simReturnStart);
    const simKeys = new Set<string>();
    for (const match of simBody.matchAll(/^\s{4}([a-zA-Z0-9_]+)\s*(?::|\()/gm)) {
      simKeys.add(match[1]);
    }

    const unknown = apiKeys.filter((k) => !simKeys.has(k) && !(k in DESKTOP_API_NON_SIM_ROLES));
    const stale = Object.keys(DESKTOP_API_NON_SIM_ROLES).filter((k) => !apiKeys.includes(k) || simKeys.has(k));
    expect(unknown, `VigilDesktopApi method(s) missing from createDevSimClient and DESKTOP_API_NON_SIM_ROLES: ${unknown.join(', ')}`).toEqual([]);
    expect(stale, `Stale DESKTOP_API_NON_SIM_ROLES entry(ies): ${stale.join(', ')}`).toEqual([]);
  });

  it('keeps DesktopRuntimeStatus fields identical between electron/sharedTypes.ts and src/types.ts', () => {
    const electronKeys = extractInterfaceKeys(readRepo('electron/sharedTypes.ts'), 'DesktopRuntimeStatus');
    const rendererKeys = extractInterfaceKeys(readRepo('src/types.ts'), 'DesktopRuntimeStatus');
    expect(rendererKeys).toEqual(electronKeys);
  });

  it('keeps serializeMcpConfigPayload fields synced with serializeAgentLockConfig', () => {
    const sample = {
      ...createFocusStudyPolicy('Personal Agent'),
      blockedApps: ['steam'],
      tasks: ['写完契约测试'],
    };
    const agentLockLines = serializeAgentLockConfig(sample).trim().split('\n');
    const agentLockKeys = new Set(
      agentLockLines
        .map((line) => line.split('=')[0])
        .map((k) => (k === 'app_group' ? 'app_groups' : k)),
    );
    const mcpPayload = JSON.parse(serializeMcpConfigPayload(sample));
    const mcpKeys = new Set(Object.keys(mcpPayload));
    const missingInMcp = [...agentLockKeys].filter((k) => !mcpKeys.has(k)).sort();
    expect(missingInMcp, `serializeMcpConfigPayload missing field(s) from serializeAgentLockConfig: ${missingInMcp.join(', ')}`).toEqual([]);
    expect(mcpPayload.blocked_apps).toEqual(['steam']);

    const withoutBlockedApps = JSON.parse(
      serializeMcpConfigPayload({ ...createFocusStudyPolicy('Personal Agent'), blockedApps: undefined }),
    );
    expect(withoutBlockedApps.blocked_apps).toEqual([]);
  });

  it('enforces scope, mainFrame identity, and allowed URLs uniformly in createIpcRegistrar', () => {
    const handles = new Map<string, (event: any, ...args: any[]) => any>();
    const listeners = new Map<string, (event: any, ...args: any[]) => void>();
    const fakeIpcMain = {
      handle: (ch: string, fn: any) => { handles.set(ch, fn); },
      removeHandler: (ch: string) => { handles.delete(ch); },
      on: (ch: string, fn: any) => { listeners.set(ch, fn); },
      off: (ch: string) => { listeners.delete(ch); },
    };
    const registrar = createIpcRegistrar({
      ipcMain: fakeIpcMain,
      isAllowedUrl: (url) => url.startsWith('file:///app/'),
      isScopeSender: (scope, id) =>
        (scope === 'main' && id === 1) ||
        (scope === 'warning' && id === 2) ||
        (scope === 'toast' && id === 3),
    });

    const invokeFn = vi.fn(() => true);
    const sendFn = vi.fn();
    const disposeHandle = registrar.handle('vigil:get-privacy-mode', invokeFn, 'main');
    const disposeOn = registrar.on('warning:resize', sendFn, 'warning');

    const mainFrame = { url: 'file:///app/index.html' };
    const subFrame = { url: 'file:///app/index.html' };
    const evilFrame = { url: 'https://evil.example/' };

    // Valid main invoke succeeds
    expect(handles.get('vigil:get-privacy-mode')!({ sender: { id: 1, mainFrame }, senderFrame: mainFrame })).toBe(true);
    // Wrong scope / iframe / disallowed URL all throw
    expect(() => handles.get('vigil:get-privacy-mode')!({ sender: { id: 2, mainFrame }, senderFrame: mainFrame }))
      .toThrow('Unauthorized IPC sender');
    expect(() => handles.get('vigil:get-privacy-mode')!({ sender: { id: 1, mainFrame }, senderFrame: subFrame }))
      .toThrow('Unauthorized IPC frame');
    expect(() => handles.get('vigil:get-privacy-mode')!({ sender: { id: 1, mainFrame: evilFrame }, senderFrame: evilFrame }))
      .toThrow('Unauthorized IPC origin');

    // One-way IPC drops wrong scope, iframe, and bad URL silently (fail-closed)
    listeners.get('warning:resize')!({ sender: { id: 1, mainFrame }, senderFrame: mainFrame }, { width: 100, height: 40 });
    listeners.get('warning:resize')!({ sender: { id: 2, mainFrame }, senderFrame: subFrame }, { width: 100, height: 40 });
    listeners.get('warning:resize')!({ sender: { id: 2, mainFrame: evilFrame }, senderFrame: evilFrame }, { width: 100, height: 40 });
    expect(sendFn).not.toHaveBeenCalled();

    // Valid warning sender + mainFrame + allowed URL passes through
    listeners.get('warning:resize')!({ sender: { id: 2, mainFrame }, senderFrame: mainFrame }, { width: 100, height: 40 });
    expect(sendFn).toHaveBeenCalledTimes(1);

    disposeHandle();
    disposeOn();
    expect(handles.size).toBe(0);
    expect(listeners.size).toBe(0);
  });
});
