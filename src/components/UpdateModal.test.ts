import { describe, expect, it } from 'vitest';
import {
  formatUpdateBytes,
  installActionLabel,
  isUpdateActionable,
  isUpdateBusy,
  shortInstallActionLabel,
} from './UpdateModal';
import { orbPassThrough } from '../engine/orbitPointer';
import type { AppUpdateState } from '../types';

const baseState: AppUpdateState = {
  phase: 'available',
  currentVersion: '2.13.0',
  latestVersion: '2.13.1',
  isPortable: false,
};

describe('UpdateModal helpers', () => {
  it('formats installer byte sizes clearly', () => {
    expect(formatUpdateBytes(undefined)).toBe('');
    expect(formatUpdateBytes(0)).toBe('');
    expect(formatUpdateBytes(512 * 1024)).toBe('512 KB');
    expect(formatUpdateBytes(68 * 1024 * 1024)).toBe('68.0 MB');
  });

  it('classifies busy and actionable update phases', () => {
    expect(isUpdateBusy('idle')).toBe(false);
    expect(isUpdateBusy('available')).toBe(false);
    expect(isUpdateBusy('ready')).toBe(false);
    expect(isUpdateBusy('checking')).toBe(true);
    expect(isUpdateBusy('downloading')).toBe(true);
    expect(isUpdateBusy('verifying')).toBe(true);
    expect(isUpdateBusy('installing')).toBe(true);

    expect(isUpdateActionable('idle')).toBe(false);
    expect(isUpdateActionable('up_to_date')).toBe(false);
    expect(isUpdateActionable('error')).toBe(false);
    expect(isUpdateActionable('available')).toBe(true);
    expect(isUpdateActionable('downloading')).toBe(true);
    expect(isUpdateActionable('verifying')).toBe(true);
    expect(isUpdateActionable('ready')).toBe(true);
    expect(isUpdateActionable('installing')).toBe(true);
  });

  it('produces accurate install action labels for simulated, portable, and setup builds', () => {
    expect(installActionLabel(baseState, true)).toBe('模拟安装并重启');
    expect(shortInstallActionLabel(baseState, true)).toBe('模拟安装');

    expect(installActionLabel({ ...baseState, isPortable: true }, false)).toBe('启动新版便携程序');
    expect(shortInstallActionLabel({ ...baseState, isPortable: true }, false)).toBe('启动新版');

    expect(installActionLabel(baseState, false)).toBe('立即覆盖更新并重启（免退出令）');
    expect(shortInstallActionLabel(baseState, false)).toBe('立即安装');
  });

  it('keeps mouse input on the update banner over transparent Electron home surface', () => {
    const insideBanner = {
      closest: (selector: string) => (selector.includes('.update-banner') ? {} : null),
    };
    expect(orbPassThrough(insideBanner, false)).toBe(false);
  });
});
