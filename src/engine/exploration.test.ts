import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  featureGroups,
  featureIds,
  featureSummary,
  goalSyncPrompt,
  guideFor,
  matchesFeature,
  nextFeature, essentials, suggestedFeatures, introductions,
  readProgress,
  type Feature,
} from './exploration';
import { extensionPages } from './extensionPages';
import {
  FOCUS_OFF_TARGET_GRACE_MS,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
} from '../../server/limits.js';
import { tourLive } from './tourLive';

const context = { localGuardian: true, canWrite: true, paired: true, extensionPath: 'C:\\VIGIL\\extension' };
const configFeatures = new Set<Feature>(['guardian', 'companion', 'sync', 'ruleCollab', 'extension']);

describe('功能探索', () => {
  it('按浏览器或插件搜索扩展指引，区分正式安装和临时调试', () => {
    for (const term of ['Edge', 'Chrome', 'firefox', '火狐', '插件', '商店', 'AMO', 'ZIP', 'XPI', '路径']) {
      expect(matchesFeature('extension', term)).toBe(true);
    }
    const guide = guideFor('extension', context);
    const firefoxStore = extensionPages.find(entry => entry.id === 'firefox')!.store;
    expect(firefoxStore).toBe('https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/');
    expect(guide.prompt).toContain(firefoxStore);
    expect(guide.prompt).toContain('添加到 Firefox');
    expect(guide.prompt).toContain('about:debugging');
    expect(guide.prompt).not.toContain('从文件安装附加组件');
    expect(guide.prompt).not.toContain('复制 XPI 路径');
    expect(guide.prompt).toContain('复制 ZIP 路径');
    expect(guide.prompt).toContain('重启 Firefox');
    expect(guide.prompt).toContain(context.extensionPath);
  });

  it('登记了常访站点候选与已配对设备管理指引', () => {
    expect(featureSummary('websites').summary).toContain('常访站点');
    expect(guideFor('websites', context).tourSteps.some((step) => step.body.includes('常访站点候选'))).toBe(true);
    const privacy = guideFor('privacy', context);
    expect(privacy.tourSteps.some((step) => step.selector === '[data-tour="settings-devices"]')).toBe(true);
    for (const term of ['重新连接', '重连', '重新配对', '升级客户端', '旧版适配器维护']) {
      expect(matchesFeature('companion', term)).toBe(true);
    }
    for (const term of [
      '主题样式',
      '小悬浮球',
      '快捷面板',
      '计时按钮',
      '点选控件',
      '上传主题',
      '保存为主题样式',
      '整体外观',
      '样式工作台',
      '调色盘',
      '摇杆',
      '图片背景',
      '背景虚化',
      '毛玻璃',
    ])
      expect(matchesFeature('privacy', term)).toBe(true);
    for (const removed of ['统一为全局主题', '导出主题'])
      expect(matchesFeature('privacy', removed)).toBe(false);
    expect(privacy.tourSteps.map(step => step.selector)).toEqual(expect.arrayContaining([
      '[data-tour="settings-update"]', '[data-tour="settings-theme"]', '[data-tour="settings-backup"]',
    ]));
    expect(matchesFeature('privacy', '设备')).toBe(true);
    expect(matchesFeature('privacy', '令牌')).toBe(true);
  });

  it('扩展指引承诺商店安装与临时 ZIP 调试入口，不宣称可复制 XPI 路径', () => {
    const summary = featureSummary('extension').summary;
    expect(summary).toContain('ZIP 路径');
    expect(summary).toContain('附加组件商店');
    expect(summary).not.toContain('签名 XPI 路径');
    const guide = guideFor('extension', context);
    expect(guide.tourSteps.some((step) => step.body.includes('Firefox 附加组件商店'))).toBe(true);
    const drawer =
      readFileSync(new URL('../components/SettingsDrawer.tsx', import.meta.url), 'utf8') +
      '\n' +
      readFileSync(new URL('../components/settings/SettingsExtensionTab.tsx', import.meta.url), 'utf8');
    expect(drawer).toContain('复制 ZIP 路径');
    expect(drawer).toContain('Firefox 附加组件商店');
    expect(drawer).toContain('复制商店链接');
    expect(drawer).not.toContain('复制 XPI');
    expect(drawer).not.toContain('开发者中心');
    expect(guide.prompt).not.toContain('复制 XPI');
  });

  it('只恢复已知的功能编号，兼容 v1 迁移且不重复计数', () => {
    expect(readProgress(null)).toEqual([]);
    expect(readProgress('{broken')).toEqual([]);
    expect(readProgress('{"goals":true}')).toEqual([]);
    expect(readProgress('["goals","old","goals","timer"]')).toEqual(['timer', 'goals']);
    expect(readProgress(null, '["rules","goals"]')).toEqual(['goals', 'appGroups']);
  });

  it('所有功能都有清晰分组、路径指引与用户可亲自点击上手的交互步骤', () => {
    const groupIds = new Set(featureGroups.map(g => g.id));
    expect(featureIds.length).toBeGreaterThanOrEqual(18);
    let interactiveSteps = 0;

    for (const id of featureIds) {
      const meta = featureSummary(id);
      const guide = guideFor(id, context);
      expect(groupIds.has(meta.group)).toBe(true);
      expect(meta.summary.length).toBeGreaterThan(8);
      expect(guide.tourSteps.length).toBeGreaterThan(0);
      for (const step of guide.tourSteps) {
        expect(step.title).toBeTruthy();
        expect(step.body).toBeTruthy();
        expect(step.path).toBeTruthy();
        expect(step.target.view).toBeTruthy();
        if (step.waitFor === 'click') {
          expect(step.selector).toBeTruthy();
          expect(step.actionHint).toBeTruthy();
          interactiveSteps++;
        }
      }
    }
    expect(interactiveSteps).toBeGreaterThanOrEqual(25);
  });

  it('tourLive 临时演示状态可订阅并自动清零', () => {
    const seen: Array<string | null> = [];
    const unsub = tourLive.subscribe(v => seen.push(v));
    tourLive.set('breath-overlay');
    tourLive.set('breath-overlay');
    tourLive.set(null);
    unsub();
    expect(seen).toEqual(['breath-overlay', null]);
    expect(tourLive.get()).toBeNull();
  });

  it('只在真正需要配置或接入助手的功能中提供提示词，不给普通功能塞无用提示词', () => {
    for (const id of featureIds) {
      const meta = featureSummary(id);
      const guide = guideFor(id, context);
      const shouldHavePrompt = configFeatures.has(id);
      expect(meta.hasConfigPrompt).toBe(shouldHavePrompt);
      expect(Boolean(guide.prompt)).toBe(shouldHavePrompt);
      const anyStepPrompt = guide.tourSteps.some(s => Boolean(s.prompt));
      expect(anyStepPrompt).toBe(shouldHavePrompt);
    }
  });

  it('目录和快捷搜索共用功能名称、分组、快捷键和描述', () => {
    expect(featureIds.filter(id => matchesFeature(id, '底座 额度'))).toEqual(['quotas']);
    expect(guideFor('quotas', context).tourSteps.map(step => step.selector)).toEqual([
      '[data-tour="orbit-status"]', '[data-tour="quota-open"]', '[data-tour="quota-card"]',
    ]);
    expect(matchesFeature('extension', 'Firefox 配置提示词')).toBe(true);
    expect(matchesFeature('orbit', 'ctrl + k')).toBe(true);
    expect(featureIds.filter(id => matchesFeature(id, ' CTRL+K '))).toEqual(['orbit']);
    for (const query of ['Nightly', '稳定版']) {
      expect(matchesFeature('updates', query)).toBe(true);
    }
    expect(featureIds.filter(id => matchesFeature(id, '更新提醒'))).toEqual(['updates']);
    expect(featureSummary('updates').summary).toContain('醒目的更新按钮');
    expect(featureSummary('updates').summary).toContain('更新完成窗口');
    expect(matchesFeature('updates', '重启')).toBe(true);
    expect(guideFor('updates', context).tourSteps[1].body).toContain('更新完成窗口');
    expect(featureIds.filter(id => matchesFeature(id, '中央倒计时'))).toEqual(['timer']);
    expect(featureIds.filter(id => matchesFeature(id, '正计时'))).toEqual(['flow']);
    expect(featureIds.filter(id => matchesFeature(id, '截止时刻'))).toEqual(['deadline']);
    expect(featureIds.filter(id => matchesFeature(id, '纯净 壁纸'))).toEqual(['zen']);
    expect(featureIds.filter(id => matchesFeature(id, '系统全屏'))).toEqual(['zen']);
    expect(guideFor('zen', context).tourSteps.map(step => step.selector)).toEqual([
      '[data-tour="orbit-action-0"]',
      '[data-tour="zen-btn"]',
      '[data-tour="zen-exit-btn"]',
      '[data-tour="minimize-btn"]',
    ]);
    for (const keyword of ['本轮目标', '移出本轮', '自由专注'])
      expect(matchesFeature('goals', keyword)).toBe(true);
    expect(featureIds.filter(id => matchesFeature(id, '微步骤'))).toEqual(['goals']);
    expect(featureIds.filter(id => matchesFeature(id, '审批与应急'))).toEqual(['requests', 'emergency', 'breathGate']);
    expect(featureIds.every(id => matchesFeature(id, '演示'))).toBe(true);
  });

  it('优先指引未体验的功能，跳过当前项，全部完成后仍可查看', () => {
    expect(suggestedFeatures([])).toEqual(essentials);
    expect(suggestedFeatures(['sync', 'timer'])).toEqual([...essentials, 'sync']);
    expect(nextFeature([], 'orbit')).toBeUndefined();
    expect(nextFeature(['goals'], 'timer')).toBe('soundscape');
    expect(nextFeature(essentials)).toBeUndefined();
    for (const id of featureIds) {
      expect(introductions[id].length).toBeLessThanOrEqual(48);
      expect(matchesFeature(id, introductions[id])).toBe(true);
    }
    expect(nextFeature(['timer'])).toBe('goals');
    expect(nextFeature(['timer'], 'privacy')).toBe('goals');
    expect(nextFeature(['timer'], 'updates')).toBe('goals');
    expect(nextFeature(featureIds.filter(id => id !== 'sync'), 'sync')).toBeUndefined();
    expect(nextFeature(featureIds)).toBeUndefined();
  });

  it('提供专注预期校验目录、搜索词与真实按钮步骤', () => {
    const graceSeconds = Math.round(FOCUS_OFF_TARGET_GRACE_MS / 1000);
    const summary = featureSummary('focusExpect');
    expect(featureIds).toContain('focusExpect');
    expect(summary.group).toBe('focus');
    expect(summary.summary).toContain(`${graceSeconds} 秒`);
    expect(summary.summary).toContain('助手不能读取实时专注状态');
    expect(summary.summary).toContain('允许范围');
    expect(summary.summary).toContain('额外放行');
    expect(summary.summary).toContain('已授权');
    expect(summary.summary).toContain('未授权');
    expect(summary.summary).toContain('宵禁');
    expect(summary.summary).not.toContain('预期应用组');
    expect(summary.summary).not.toContain('应用分组');
    expect(summary.summary).not.toContain('不限时应用');
    expect(introductions.focusExpect).not.toContain('预期应用组');
    for (const query of ['预期应用', '预期网站', '预期放行', '允许范围', '自动暂停', '锁屏', '助手可修改预期']) {
      expect(matchesFeature('focusExpect', query)).toBe(true);
    }
    const guide = guideFor('focusExpect', context);
    expect(guide.name).toBe('专注预期校验');
    expect(guide.tourSteps.map(s => s.selector)).toEqual([
      '[data-tour="orbit-action-0"]',
      '[data-tour="goal-more"]',
      '[data-tour="goal-expect-open"]',
      '[data-tour="goal-expect-details"]',
      '[data-tour="goal-expect"]',
      '[data-tour="timer-primary-btn"]',
    ]);
    expect(guide.tourSteps.map(s => s.title)).toEqual([
      '点击「今日专注」', '打开目标操作', '查看预期应用与网站',
      '核对预期与放行状态', '关闭预期详情', '开始专注观察校验',
    ]);
    expect(guide.tourSteps[1].liveEffect).toBe('focus-expect-demo');
    expect(guide.tourSteps[1].waitFor).toBe('click');
    expect(guide.tourSteps[2].body).toContain('预期应用');
    expect(guide.tourSteps[2].body).toContain('预期网站');
    expect(guide.tourSteps[2].body).not.toContain('应用分组');
    expect(guide.tourSteps[2].body).not.toContain('预期应用组');
    expect(guide.tourSteps[2].body).not.toContain('不限时应用');
    expect(guide.tourSteps[3].body).toContain('mooc.example');
    expect(guide.tourSteps[3].body).toContain('放行');
    expect(guide.tourSteps[3].body).toContain('未授权');
    expect(guide.tourSteps[3].body).toContain('已授权');
    expect(guide.tourSteps[3].body).toContain('可修改助手');
    expect(guide.tourSteps[3].body).toContain('宵禁');
    expect(guide.tourSteps[3].more).toContain('预期范围过大');
    expect(guide.tourSteps[3].more).not.toContain('预期应用组');
    expect(guide.tourSteps[4].waitFor).toBe('click');
    expect(guide.tourSteps[5].waitFor).toBe('click');
    expect(guide.tourSteps[5].body).toContain(`${graceSeconds} 秒`);
    expect(guide.tourSteps[5].body).toContain('退出演示后');
    expect(guide.tourSteps[5].body).toContain('模拟锁屏');
    expect(guide.tourSteps[5].body).toContain('隐私模式');
    expect(guide.tourSteps[5].body).toContain('允许范围');
    expect(guide.tourSteps[5].more).toContain('签名快照');
    expect(guide.prompt).toBeUndefined();
  });

  it('根据当前守护者状态调整外部助手与目标同步引导路径', () => {
    const compNoGuardian = guideFor('companion', { ...context, localGuardian: false });
    expect(compNoGuardian.tourSteps[2].target).toEqual({ view: 'settings', settingsTab: 'companion' });
    expect(compNoGuardian.tourSteps[2].body).toContain('点击「开启外部助手」');
    expect(compNoGuardian.prompt).toContain('连接地址与网络诊断');
    expect(compNoGuardian.prompt).toContain('HTTP 直连');
    expect(guideFor('companion', context).tourSteps[2].body).toContain('复制连接提示词');

    const syncNoGuardian = guideFor('sync', { ...context, localGuardian: false });
    expect(syncNoGuardian.tourSteps[1].target).toEqual({ view: 'settings', settingsTab: 'companion' });

    const syncWithGuardian = guideFor('sync', context);
    expect(syncWithGuardian.tourSteps[1].target).toEqual({ view: 'settings', settingsTab: 'companion' });
    expect(syncWithGuardian.tourSteps[2].target).toEqual({ view: 'today' });
  });

  it('引导助手发现授权范围，停用旧工具，不复制连接密钥或用户数据', () => {
    for (const term of ['目标管理', '全部目标', '专注复盘', '能力发现']) {
      expect(matchesFeature('sync', term)).toBe(true);
    }
    for (const token of ['tools/list', 'discover', 'vigil_list_goals', 'vigil_create_goal', 'vigil_update_goal', 'vigil_move_goal', 'vigil_delete_goal', 'vigil_restore_goal', 'vigil_focus_history', 'vigil_goal_receipt', 'todayGoals', 'synced']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(guideFor('sync', context).prompt).toBe(goalSyncPrompt);
    for (const token of ['goalId','baseRevision','targetRevision','accepted','items','partial','nextCursor']) {
      expect(goalSyncPrompt).toContain(token);
    }
    for (const token of ['expectedDomains', 'expectedApps']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_APPS}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
    expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_DOMAIN_MAX_LENGTH}`);
    expect(goalSyncPrompt).toContain(`${FOCUS_OFF_TARGET_GRACE_MS / 1000} 秒`);
    expect(goalSyncPrompt).toContain('整体替换');
    expect(goalSyncPrompt).toContain('清空');
    expect(goalSyncPrompt).toContain('省略');
    expect(goalSyncPrompt).toContain('允许范围');
    expect(goalSyncPrompt).toContain('额外放行');
    expect(goalSyncPrompt).toContain('宵禁');
    expect(goalSyncPrompt).not.toContain('expectedAppGroupId');
    expect(goalSyncPrompt).not.toContain('预期应用组');
    expect(featureSummary('sync').summary).toContain('预期应用');
    expect(featureSummary('sync').summary).toContain('预期网站');
    expect(featureSummary('sync').summary).not.toContain('预期应用组');
    expect(matchesFeature('sync', '预期应用')).toBe(true);
    expect(matchesFeature('sync', '预期网站')).toBe(true);
    expect(goalSyncPrompt).not.toMatch(/\b(list_goals|add_goal|set_goal_expectation|vigil_set_tasks)\b/);
    const runtime = { ...context, hasBridgeToken: true, localAdminToken: 'PRIVATE', bridgeToken: 'PRIVATE', goals: ['PRIVATE'] };
    for (const id of featureIds) {
      const prompt = guideFor(id, runtime).prompt ?? '';
      expect(prompt).not.toContain('PRIVATE');
      expect(prompt.includes(context.extensionPath)).toBe(id === 'extension');
    }
  });

  it('提供悬浮球思考气泡的目录、搜索词、隐私说明与真实最小化步骤', () => {
    expect(featureIds).toContain('thoughts');
    for (const query of ['思考气泡', '悬浮球', '计划到点', '快捷跳转', '隐私保护']) {
      expect(matchesFeature('thoughts', query)).toBe(true);
    }
    const summary = featureSummary('thoughts').summary;
    expect(summary).toContain('主窗口隐藏或最小化');
    expect(summary).toContain('通用摘要');
    expect(summary).toContain('快捷跳转图标');
    expect(guideFor('thoughts', context).tourSteps.map((step) => step.selector)).toEqual([
      '[data-tour="orbit-action-0"]',
      '[data-tour="minimize-btn"]',
    ]);
  });
});
