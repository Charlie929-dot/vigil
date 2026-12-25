import { describe, expect, it } from 'vitest';
import { parseTasks } from './devSimSchema';

describe('开发预览注入任务预期字段', () => {
  it('保留并规范化预期应用组与预期网站', () => {
    const tasks = parseTasks([
      {
        name: ' 复习高数 ',
        expectedAppGroupId: ' study ',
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
      expectedAppGroupId: 'study',
      expectedDomains: ['mooc.example'],
    });
    expect(tasks[1]).toMatchObject({
      name: '父目标',
      children: [{ name: '子目标', expectedDomains: ['docs.example'] }],
    });
    expect(tasks[2]).toBe('普通任务');
  });

  it('拒绝非法或超限的预期应用组与网站', () => {
    expect(() => parseTasks([{ name: 'a', expectedAppGroupId: ['study'] }])).toThrow('tasks[0] 预期应用组无效');
    expect(() => parseTasks([{ name: 'a', expectedAppGroupId: 'x'.repeat(65) }])).toThrow('tasks[0] 预期应用组无效');
    expect(() => parseTasks([{ name: 'a', expectedAppGroupId: 'study\n' }])).toThrow('tasks[0] 预期应用组无效');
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
  });

  it('空预期字段按清空处理且不写入注入对象', () => {
    expect(parseTasks([{ name: 'a', expectedAppGroupId: '', expectedDomains: [] }])).toEqual([{ name: 'a' }]);
    expect(parseTasks([{ name: 'a', expectedAppGroupId: null, expectedDomains: null }])).toEqual([{ name: 'a' }]);
  });
});
