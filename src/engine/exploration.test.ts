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
import { tourLive } from './tourLive';

const context = { localGuardian: true, canWrite: true, paired: true, extensionPath: 'C:\\VIGIL\\extension' };
const configFeatures = new Set<Feature>(['guardian', 'companion', 'sync', 'ruleCollab', 'extension']);

describe('功能探索', () => {
  it('按浏览器或插件搜索扩展指引，区分正式安装和临时调试', () => {
    for (const term of ['Edge', 'Chrome', 'firefox', '火狐', '插件', 'ZIP', 'XPI', '路径']) {
      expect(matchesFeature('extension', term)).toBe(true);
    }
    const guide = guideFor('extension', context);
    expect(guide.prompt).toContain('about:addons');
    expect(guide.prompt).toContain('about:debugging');
    expect(guide.prompt).toContain('签名');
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
    expect(matchesFeature('privacy', '设备')).toBe(true);
    expect(matchesFeature('privacy', '令牌')).toBe(true);
  });

  it('扩展指引只承诺界面真实提供的 ZIP 路径入口，不宣称可复制 XPI 路径', () => {
    const summary = featureSummary('extension').summary;
    expect(summary).toContain('ZIP 路径');
    expect(summary).not.toContain('签名 XPI 路径');
    const guide = guideFor('extension', context);
    expect(guide.tourSteps.some((step) => step.body.includes('XPI 路径下载'))).toBe(true);
    const drawer =
      readFileSync(new URL('../components/SettingsDrawer.tsx', import.meta.url), 'utf8') +
      '\n' +
      readFileSync(new URL('../components/settings/SettingsExtensionTab.tsx', import.meta.url), 'utf8');
    expect(drawer).toContain('复制 ZIP 路径');
    expect(drawer).not.toContain('复制 XPI');
    expect(drawer).toContain('不附带 .xpi');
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
    expect(featureIds.filter(id => matchesFeature(id, '中央倒计时'))).toEqual(['timer']);
    expect(featureIds.filter(id => matchesFeature(id, '正计时'))).toEqual(['flow']);
    expect(featureIds.filter(id => matchesFeature(id, '截止时刻'))).toEqual(['deadline']);
    expect(featureIds.filter(id => matchesFeature(id, '纯净 壁纸'))).toEqual(['zen']);
    expect(featureIds.filter(id => matchesFeature(id, '系统全屏'))).toEqual(['zen']);
    expect(guideFor('zen', context).tourSteps.map(step => step.selector)).toEqual([
      '[data-tour="orbit-action-0"]',
      '[data-tour="zen-btn"]',
      '[data-tour="zen-pure-btn"]',
      '[data-tour="zen-pure-btn"]',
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

  it('只提供目标写入动作，不复制连接密钥或用户数据', () => {
    expect(guideFor('sync', context).prompt).toBe(goalSyncPrompt);
    for (const token of ['vigil_request', '/api/companion', 'list_goals', 'add_goal', 'append_goal', 'rename_goal', 'move_goal', 'delete_goal', 'goalId', 'baseRevision', 'targetGoalId', 'accepted', 'items', 'children', 'goalIds', '待安排']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(goalSyncPrompt).not.toContain('vigil_set_tasks');
    const runtime = { ...context, hasBridgeToken: true, localAdminToken: 'PRIVATE', bridgeToken: 'PRIVATE', goals: ['PRIVATE'] };
    for (const id of featureIds) {
      const prompt = guideFor(id, runtime).prompt ?? '';
      expect(prompt).not.toContain('PRIVATE');
      expect(prompt.includes(context.extensionPath)).toBe(id === 'extension');
    }
  });
});
