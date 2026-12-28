import { describe, expect, it } from 'vitest';
import { parseDeskPatch, parseTasks } from './devSimSchema';
import {
  DEV_SIM_CREDENTIAL_SIGNATURE,
  DEV_SIM_CREDENTIAL_TOKEN_PREFIX,
  parseSimulatedGoalExpectationCredentials,
} from './devSimCredentials';

describe('开发预览注入任务预期字段', () => {
  it('保留并规范化预期应用与预期网站', () => {
    const tasks = parseTasks([
      {
        name: ' 复习高数 ',
        expectedApps: ['Code.exe'],
        expectedDomains: ['https://www.Mooc.example/learn?x=1', 'mooc.example'],
      },
      {
        name: '父目标',
        children: [{ name: '子目标', expectedDomains: ['docs.example'] }],
      },
      '普通任务',
    ]);
    expect(tasks[0]).toEqual({
      name: '复习高数',
      expectedApps: ['code'],
      expectedDomains: ['mooc.example'],
    });
    expect(tasks[1]).toMatchObject({
      name: '父目标',
      children: [{ name: '子目标', expectedDomains: ['docs.example'] }],
    });
    expect(tasks[2]).toBe('普通任务');
  });

  it('拒绝非法或超限的预期应用与网站，忽略旧版预期应用组字段', () => {
    expect(() => parseTasks([{ name: 'a', expectedApps: ['chrome'] }])).toThrow('tasks[0] 预期应用无效');
    expect(() => parseTasks([{ name: 'a', expectedApps: ['Code.exe', 'chrome'] }])).toThrow('tasks[0] 预期应用无效');
    expect(() => parseTasks([{
      name: 'a',
      expectedApps: Array.from({ length: 17 }, (_, i) => `app${i}`),
    }])).toThrow('tasks[0] 预期应用无效');
    expect(() => parseTasks([{ name: 'a', expectedDomains: 'mooc.example' }])).toThrow('tasks[0] 预期网站无效');
    expect(() => parseTasks([{ name: 'a', expectedDomains: ['not a domain'] }])).toThrow('tasks[0] 预期网站无效');
    expect(() => parseTasks([{ name: 'a', expectedDomains: ['ftp://mooc.example'] }])).toThrow('tasks[0] 预期网站无效');
    expect(() => parseTasks([{ name: 'a', expectedDomains: ['mooc.example', 1] }])).toThrow('tasks[0] 预期网站无效');
    expect(() => parseTasks([{
      name: 'a',
      expectedDomains: Array.from({ length: 17 }, (_, i) => `site${i}.example`),
    }])).toThrow('tasks[0] 预期网站无效');
    expect(() => parseTasks([
      { name: '父', children: [{ name: '子', expectedDomains: ['bad domain'] }] },
    ])).toThrow('tasks[0] 预期网站无效');
    expect(parseTasks([{ name: 'a', expectedAppGroupId: 'study' }])).toEqual([{ name: 'a' }]);
  });

  it('空预期字段按清空处理且不写入注入对象', () => {
    expect(parseTasks([{ name: 'a', expectedApps: [], expectedDomains: [] }])).toEqual([{ name: 'a' }]);
    expect(parseTasks([{ name: 'a', expectedApps: null, expectedDomains: null }])).toEqual([{ name: 'a' }]);
  });

  it('接受额度不限与申请上限的模拟字段并拒绝非法值', () => {
    expect(parseDeskPatch({ daily: 0, unlimited: true, remaining: 1440, maxMinutes: 1440 })).toEqual({
      daily: 0, unlimited: true, remaining: 1440, maxMinutes: 1440,
    });
    expect(() => parseDeskPatch({ unlimited: 'yes' })).toThrow('desk.unlimited 必须是布尔值');
    expect(() => parseDeskPatch({ maxMinutes: 0 })).toThrow('desk.maxMinutes 必须是正整数');
    expect(() => parseDeskPatch({ maxMinutes: 1.5 })).toThrow('desk.maxMinutes 必须是正整数');
  });

  it('保留任务模拟编号并校验开发预览模拟凭据', () => {
    expect(parseTasks([{ id: 'dev-goal-1', name: '复习', expectedDomains: ['mooc.example'] }])).toEqual([
      { id: 'dev-goal-1', name: '复习', expectedDomains: ['mooc.example'] },
    ]);
    expect(() => parseTasks([{ id: 'bad id', name: '复习' }])).toThrow('tasks[0].id 无效');
    expect(() => parseTasks([{ id: 'x'.repeat(81), name: '复习' }])).toThrow('tasks[0].id 无效');

    const credentials = parseSimulatedGoalExpectationCredentials([
      { goalId: 'g1', apps: ['Code.exe'], domains: ['https://www.MOOC.example/a'], token: 'real-token', signature: 'real-sig' },
    ]);
    expect(credentials).toEqual([{
      id: expect.stringMatching(/^[a-z0-9]{4,32}$/),
      goalId: 'g1',
      apps: ['code'],
      domains: ['mooc.example'],
      token: `${DEV_SIM_CREDENTIAL_TOKEN_PREFIX}g1`,
      signature: DEV_SIM_CREDENTIAL_SIGNATURE,
    }]);
    expect(() => parseSimulatedGoalExpectationCredentials('bad')).toThrow('必须是数组');
    expect(() => parseSimulatedGoalExpectationCredentials([{ goalId: 'bad id', apps: ['code'] }]))
      .toThrow('goalId 无效');
    expect(() => parseSimulatedGoalExpectationCredentials([{ goalId: 'g1', apps: [] }]))
      .toThrow('需要预期应用或预期网站');
    expect(() => parseSimulatedGoalExpectationCredentials([{ goalId: 'g1', apps: ['chrome'] }]))
      .toThrow('预期应用无效');
    expect(() => parseSimulatedGoalExpectationCredentials([{ goalId: 'g1', apps: ['code'], extra: true }]))
      .toThrow('不支持的字段');
    expect(() => parseSimulatedGoalExpectationCredentials([{ goalId: 'g1', apps: ['code'], token: 1 }]))
      .toThrow('token 必须是字符串');
  });
});
