import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyGoalText } from '../engine/goalClipboard';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('FocusMemo 复制与全屏锁键访问回归测试', () => {
  it('FocusMemo 使用 copyGoalText 走桌面剪贴板回退，不再直接调用 copyBrowserText', () => {
    const src = read('./FocusMemo.tsx');
    expect(src).toContain("import { copyGoalText } from '../engine/goalClipboard'");
    expect(src).toContain('await copyGoalText(value)');
    expect(src).not.toContain('copyBrowserText');
  });

  it('打包桌面端调用 copyGoalText 优先走 window.vigilDesktop.copyText，网页端回退浏览器剪贴板', async () => {
    const desktopCopy = vi.fn(async () => {});
    const browserWrite = vi.fn(async () => { throw new Error('clipboard denied'); });
    vi.stubGlobal('window', { vigilDesktop: { copyText: desktopCopy } });
    vi.stubGlobal('navigator', { clipboard: { writeText: browserWrite } });

    await copyGoalText('专注备忘条目');
    expect(desktopCopy).toHaveBeenCalledWith('专注备忘条目');
    expect(browserWrite).not.toHaveBeenCalled();

    const webWrite = vi.fn(async () => {});
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { clipboard: { writeText: webWrite } });
    await copyGoalText('网页备忘条目');
    expect(webWrite).toHaveBeenCalledWith('网页备忘条目');
  });

  it('全屏锁键下 TodayView 保留专注备忘按钮与整理面板入口，且仅放行备忘区域内安全按键', () => {
    const todaySrc = read('./TodayView.tsx');
    expect(todaySrc).not.toContain('{focusMemo && !zenLocked &&');
    expect(todaySrc).not.toContain('focusMemo?.panel && !zenLocked');
    expect(todaySrc).toContain('shouldBlockLockedMemoKey(e)');
  });
});
