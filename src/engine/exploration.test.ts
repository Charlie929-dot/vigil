import { describe, expect, it } from 'vitest';
import { featureIds, goalSyncPrompt, guideFor, nextFeature, readProgress } from './exploration';

const context = { localGuardian: true, canWrite: true, paired: true, extensionPath: 'C:\\VIGIL\\extension' };

describe('功能探索', () => {
  it('只恢复已知的功能编号，不重复计数', () => {
    expect(readProgress(null)).toEqual([]);
    expect(readProgress('{broken')).toEqual([]);
    expect(readProgress('{"goals":true}')).toEqual([]);
    expect(readProgress('["timer","old","timer","goals"]')).toEqual(['goals', 'timer']);
  });

  it('优先指引未体验的功能，跳过当前项，全部完成后仍可查看', () => {
    expect(nextFeature(['goals'])).toBe('timer');
    expect(nextFeature(['goals'], 'review')).toBe('timer');
    expect(nextFeature(featureIds.filter(id => id !== 'sync'), 'sync')).toBeUndefined();
    expect(nextFeature(featureIds)).toBeUndefined();
    for (const id of featureIds) {
      const guide = guideFor(id, context);
      expect(guide.steps.length).toBeGreaterThan(0);
      expect(guide.prompt).toBeTruthy();
      expect(guide.page || guide.settings).toBeTruthy();
    }
  });

  it('根据当前守护者、配对与写入权限给出下一步', () => {
    expect(guideFor('companion', { ...context, localGuardian: false }).settings).toBe('guardian');
    expect(guideFor('sync', { ...context, localGuardian: false }).settings).toBe('guardian');
    expect(guideFor('sync', { ...context, paired: false, canWrite: false }).action).toBe('先配对助手');
    expect(guideFor('sync', { ...context, canWrite: false }).action).toBe('检查写入权限');
    expect(guideFor('sync', context).page).toBe('today');
  });

  it('只提供目标写入动作，不复制连接密钥或用户数据', () => {
    expect(guideFor('sync', context).prompt).toBe(goalSyncPrompt);
    for (const token of ['vigil_request', '/api/companion', 'add_goal', 'rename_goal', 'goalId', 'accepted']) {
      expect(goalSyncPrompt).toContain(token);
    }
    expect(goalSyncPrompt).not.toContain('vigil_set_tasks');
    const runtime = { ...context, hasBridgeToken: true, localAdminToken: 'PRIVATE', bridgeToken: 'PRIVATE', goals: ['PRIVATE'] };
    for (const id of featureIds) {
      const prompt = guideFor(id, runtime).prompt;
      expect(prompt).not.toContain('PRIVATE');
      expect(prompt.includes(context.extensionPath)).toBe(id === 'extension');
    }
  });
});
