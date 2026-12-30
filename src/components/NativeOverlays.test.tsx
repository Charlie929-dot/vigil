import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeAppChangeToast } from './NativeAppChangeToast';
import { NativeWarningPill } from './NativeWarningPill';
import { NativeShieldOverlay } from './NativeShieldOverlay';

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('Native Overlays 交互与全局 DOM 清理契约', () => {
  it('NativeAppChangeToast 渲染清晰区分稍后提醒与永久忽略，并恢复全局背景样式', () => {
    const html = renderToStaticMarkup(
      createElement(NativeAppChangeToast, {
        initialPayload: {
          detectedAt: Date.now(),
          matchedRuleSummary: { 'steam.exe': ['娱乐'] },
          events: [
            {
              id: 'ev-1',
              kind: 'installed',
              process: 'steam.exe',
              label: 'Steam',
              source: 'installed',
              detectedAt: Date.now(),
            },
          ],
        },
        onInAppAction: () => {},
      }),
    );
    expect(html).toContain('Steam');
    expect(html).toContain('编辑规则组');
    expect(html).toContain('稍后提醒');
    expect(html).toContain('永久忽略');
    expect(html).toContain('app-change-toast-progress');

    const src = source('./NativeAppChangeToast.tsx');
    expect(src).toContain('const prevHtmlBg = document.documentElement.style.background');
    expect(src).toContain('const prevBodyBg = document.body.style.background');
    expect(src).toContain('document.documentElement.style.background = prevHtmlBg');
    expect(src).toContain('document.body.style.background = prevBodyBg');
    expect(src).toContain("e.key === 'Escape'");
  });

  it('NativeWarningPill 渲染倒计时进度条并采用顶部细线避让和点击展开', () => {
    const html = renderToStaticMarkup(createElement(NativeWarningPill));
    expect(html).toContain('native-warning-progress');
    expect(html).toContain('30s');
    expect(html).not.toContain('is-folded');

    const foldedHtml = renderToStaticMarkup(createElement(NativeWarningPill, { folded: true }));
    expect(foldedHtml).toContain('is-folded');
    expect(foldedHtml).toContain('native-warning-progress');

    const src = source('./NativeWarningPill.tsx');
    expect(src).not.toContain('贴边位置');
    expect(src).not.toContain('ghostOnHover');
    expect(src).toContain('onWarningFold');
    expect(html).toContain('点击展开倒计时提醒');
    expect(src).toContain('is-urgent');
  });

  it('NativeShieldOverlay 保留核心遮罩结构并包含呼吸环、取消缓冲与计时器清理', () => {
    const html = renderToStaticMarkup(
      createElement(NativeShieldOverlay, {
        initialPayload: {
          verdict: 'SHIELD',
          targetName: 'Steam',
          processName: 'steam.exe',
          headline: 'Steam · 已暂停',
          reason: '专注时段限制',
          matchedRule: 'shield',
          agentName: 'Vigil',
          agentMessage: '',
          localGuardian: true,
          graceRemaining: 3,
          graceMinutes: 1,
          curfewEnd: '06:30',
        },
        request: async () => ({ remaining: 30, fresh: true }),
        onInAppAction: () => {},
      }),
    );
    expect(html).toContain('native-shield-card');
    expect(html).toContain('回到专注');
    expect(html).toContain('快捷申请');

    const src = source('./NativeShieldOverlay.tsx');
    expect(src).toContain('取消缓冲');
    expect(src).toContain('breath-gate-ring-svg');
    expect(src).toContain('立即进入应用');
    expect(src).toContain('copyTimerRef');
    expect(src).toContain('confirmCopyTimerRef');
  });
});
