import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CountdownClock } from './CountdownClock';
import { RuleInbox } from './RuleInbox';
import { PANEL_EXIT_MS, scrollBehavior } from '../engine/motion';

beforeEach(() => {
  vi.stubGlobal('window', {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function readProjectFile(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('UI/UX 设计系统与基础控件契约', () => {
  it('面板退出时间与卸载等待一致，减少动态效果时跳过平滑滚动', () => {
    const css = readProjectFile('../styles/projection.css');
    expect(PANEL_EXIT_MS).toBeLessThanOrEqual(80);
    expect(css).not.toMatch(/workspace[^{}]*\{[^{}]*animation:\s*pane-fade/);
    for (const name of ['panel-close', 'veil-out', 'drawer-out']) {
      expect(css).toContain(`animation:${name} ${PANEL_EXIT_MS}ms`);
    }
    expect(scrollBehavior()).toBe('smooth');
    vi.stubGlobal('window', {
      matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }),
    });
    expect(scrollBehavior()).toBe('instant');
  });

  it('滑动开关有独立名称，标题和说明不会触发切换', () => {
    const components = import.meta.glob('./**/*.tsx', { query: '?raw', import: 'default', eager: true });
    for (const [path, source] of Object.entries(components)) {
      if (path.endsWith('.test.tsx') || typeof source !== 'string') continue;
      for (const [input] of source.matchAll(/<input\b[\s\S]*?\/>/g)) {
        if (!/className="(?:ag-)?switch-input\b/.test(input)) continue;
        expect(input, path).toMatch(/aria-label(?:ledby)?=/);
      }
      for (const [label] of source.matchAll(/<label\b[\s\S]*?<\/label>/g)) {
        expect(label, path).not.toMatch(/className="(?:ag-)?switch-input\b/);
      }
    }
  });

  it('main.tsx 在基础样式之后引入独立设计系统样式表', () => {
    const main = readProjectFile('../main.tsx');
    const appIdx = main.indexOf("./styles/app.css");
    const workbenchIdx = main.indexOf("./styles/workbench.css");
    const interactionsIdx = main.indexOf("./styles/interactions.css");
    const dsIdx = main.indexOf("./styles/design-system.css");
    expect(appIdx).toBeGreaterThan(-1);
    expect(workbenchIdx).toBeGreaterThan(-1);
    expect(interactionsIdx).toBeGreaterThan(-1);
    expect(dsIdx).toBeGreaterThan(interactionsIdx);
  });

  it('theme.css 定义统一的焦点环与浮层表面 Token', () => {
    const theme = readProjectFile('../../extension/theme.css');
    expect(theme).toContain('--focus-ring:');
    expect(theme).toContain('--surface-elevated:');
    expect(theme).toContain('--glass-surface:');
  });

  it('design-system.css 提供无障碍定制开关、复选框、下拉框与动效降级', () => {
    const ds = readProjectFile('../styles/design-system.css');
    expect(ds).toContain('input.switch-input[type="checkbox"]');
    expect(ds).toContain('select.text-input');
    expect(ds).toContain('prefers-reduced-motion: reduce');
  });

  it('设计系统与视图精修样式表不含已失效的孤儿选择器', () => {
    const ds = readProjectFile('../styles/design-system.css');
    const vp = readProjectFile('../styles/views-polish.css');
    for (const dead of ['.finder-search-bar', '.finder-group-title', '.finder-item-icon', '.finder-esc-kbd', '.satellite-badge']) {
      expect(ds).not.toContain(dead);
    }
    for (const dead of ['.onboarding-summary-grid', '.onboarding-summary-item', '.onboarding-site-tags', '.onboarding-local-note']) {
      expect(vp).not.toContain(dead);
    }
  });

  it('顶部轨道栏提供主题切换与应用额度快捷入口，卫星按钮带完整无障碍提示', () => {
    const orbit = readProjectFile('./Orbit.tsx');
    const workbench = readProjectFile('./Workbench.tsx');
    const requests = readProjectFile('./GuardianRequests.tsx');
    expect(orbit).toContain("'--dock-side': dockSide");
    expect(orbit).toContain("'--dock-slot': dockSlot");
    expect(orbit).toContain('title={`${label} · ${sub}`}');
    expect(orbit).toContain('data-kind={i >= 4 ? \'utility\' : \'route\'}');
    expect(workbench).toContain('data-tour="orbit-quota-btn"');
    expect(workbench).toContain('data-tour="orbit-theme-btn"');
    expect(workbench).toContain('助手设置');
    expect(requests).toContain('aria-label="助手设置"');
  });

  it('助手设置分两段视图、今日专注卡片提供显式纯享按钮且引导页第 2 步可直达后续接入', () => {
    const companion = readProjectFile('./CompanionPanel.tsx');
    const today = readProjectFile('./TodayView.tsx');
    const onboarding = readProjectFile('./OnboardingWizard.tsx');
    expect(companion).toContain('连接与权限');
    expect(companion).toContain('网络与诊断');
    expect(companion).toContain('companion-subtabs');
    expect(today).toContain('data-tour="card-pure-btn"');
    expect(onboarding).toContain('完成后连接外部助手');
    expect(onboarding).toContain('完成后安装浏览器扩展');
  });
});


describe('今日专注倒计时可发现性', () => {
  it('可编辑态提供清晰提示且不向 .ag-time 注入额外文本，不可编辑态隐藏按钮', () => {
    const editableHtml = renderToStaticMarkup(createElement(CountdownClock, {
      mode: 'focus',
      seconds: 1500,
      editable: true,
      onSave: () => {},
      onSetDeadline: () => {},
    }));
    expect(editableHtml).toContain('data-editable="true"');
    expect(editableHtml).toContain('data-tour="timer-edit"');
    expect(editableHtml).toContain('title="点击数字调整时长"');
    const plainText = editableHtml.replace(/<[^>]+>/g, '');
    expect(plainText).toBe('25:00');

    const lockedHtml = renderToStaticMarkup(createElement(CountdownClock, {
      mode: 'focus',
      seconds: 1500,
      editable: false,
      onSave: () => {},
      onSetDeadline: () => {},
    }));
    expect(lockedHtml).not.toContain('ag-time-edit');
    expect(lockedHtml).not.toContain('data-editable="true"');
  });
});


describe('守护规则协作条双态展示', () => {
  it('无待签提案时呈紧凑静默态，有待签提案时直接展开提案卡', () => {
    const now = Date.now();
    const quietHtml = renderToStaticMarkup(createElement(RuleInbox, {
      desk: {
        data: { remaining: 18, daily: 30, fresh: true, background: true, history: [], rulePartners: [{ id: 'p1', name: 'Muse' }], ruleProposals: [] },
        peers: undefined,
        selection: { app: '', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: new Map() },
      } as any,
      copy: async () => {},
      hasDraft: false,
      now,
    }));
    expect(quietHtml).toContain('data-pending="false"');

    const pendingHtml = renderToStaticMarkup(createElement(RuleInbox, {
      desk: {
        data: {
          remaining: 18, daily: 30, fresh: true, background: true, history: [],
          rulePartners: [{ id: 'p1', name: 'Muse' }],
          ruleProposals: [{
            id: 'prop-1', peerId: 'p1', name: 'Muse', from: 'agent', revision: 1,
            reason: '给晚间阅读留一点时间。', changes: ['共享额度（分钟） · 30 → 45'],
            status: 'pending', expires: now + 600_000,
          }],
        },
        peers: undefined,
        selection: { app: '', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: new Map() },
      } as any,
      copy: async () => {},
      hasDraft: false,
      now,
    }));
    expect(pendingHtml).toContain('data-pending="true"');
    expect(pendingHtml).toContain('提出了修改');
    expect(pendingHtml).toContain('同意并应用');
    expect(pendingHtml).toContain('拒绝');
  });
});
