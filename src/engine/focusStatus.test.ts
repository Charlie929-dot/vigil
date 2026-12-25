import { expect, it } from 'vitest';
import type { AutoPauseReason, FocusTask } from '../types';
import { resolveExpectation } from './focusExpectation';
import {
  buildRoundFocusView,
  describeGoalExpectation,
  expectationTitle,
  expectationWarning,
  focusStatusFromPresence,
  type FocusUiStatus,
} from './focusStatus';

const group = (id: string, label: string, apps: string[]) => ({
  id, label, apps, start: '00:00', end: '00:00', minutes: 30, usedMinutes: 0, color: '#000',
});

const study = group('study', '学习工具', ['code']);
const baseExpected = resolveExpectation(
  [{ expectedAppGroupId: 'study' }, { expectedDomains: ['mooc.example'] }],
  { appGroups: [study] },
);

const viewInput = {
  expected: baseExpected,
  status: { state: 'match' } as FocusUiStatus,
  privacy: false,
  watcherReady: true,
  timerActive: true,
  pausedReason: undefined as AutoPauseReason | undefined,
  now: 10000,
};

it('combines group labels and sorted domains in expectationTitle', () => {
  expect(expectationTitle(baseExpected)).toBe('学习工具 · mooc.example');
  expect(expectationTitle(resolveExpectation([{ expectedDomains: ['b.example', 'a.example'] }], null)))
    .toBe('a.example · b.example');
  expect(expectationTitle(resolveExpectation([], null))).toBe('');
});

it('returns warning copy for missing app groups and oversized expectations', () => {
  expect(expectationWarning(baseExpected)).toBeUndefined();
  expect(expectationWarning(resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] })))
    .toBe('预期应用组已不存在，本轮不校验');
  expect(expectationWarning(resolveExpectation(
    [{ expectedAppGroupId: 'gone' }, { expectedDomains: ['mooc.example'] }],
    { appGroups: [] },
  ))).toBe('预期应用组已不存在，仅按预期网站校验');
  expect(expectationWarning(resolveExpectation(
    [{ expectedAppGroupId: 'gone' }, { expectedAppGroupId: 'study' }],
    { appGroups: [study] },
  ))).toBe('预期应用组已不存在，仅按其余预期应用校验');
  expect(expectationWarning(resolveExpectation(
    [{ expectedAppGroupId: 'gone' }, { expectedAppGroupId: 'study' }, { expectedDomains: ['mooc.example'] }],
    { appGroups: [study] },
  ))).toBe('预期应用组已不存在，仅按其余预期应用与网站校验');
  expect(expectationWarning({ ...baseExpected, tooLarge: true, active: false }))
    .toBe('预期范围过大，本轮不校验');
});

it('describes goal expectations with labels, normalized domains and missing group flag', () => {
  expect(describeGoalExpectation({ expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] }, [study]))
    .toEqual({ summary: '学习工具 · mooc.example', missingGroup: false });
  expect(describeGoalExpectation({ expectedDomains: ['b.example', 'a.example'] }, [study]))
    .toEqual({ summary: 'a.example · b.example', missingGroup: false });
  expect(describeGoalExpectation({ expectedDomains: ['https://www.Mooc.example/a'] }, [study]))
    .toEqual({ summary: 'mooc.example', missingGroup: false });
  expect(describeGoalExpectation({ expectedAppGroupId: 'gone', expectedDomains: ['mooc.example'] }, [study]))
    .toEqual({ summary: 'mooc.example', missingGroup: true });
  expect(describeGoalExpectation({ expectedAppGroupId: 'gone' }, [study]))
    .toEqual({ summary: '', missingGroup: true });
  expect(describeGoalExpectation({}, [study])).toEqual({ summary: '', missingGroup: false });
});

it('builds exact live status copy for match, pending, paused, privacy, neutral, unavailable and device states', () => {
  expect(buildRoundFocusView({ ...viewInput, status: { state: 'match', current: { process: 'code' } } }).line)
    .toBe('当前：VS Code ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'offTargetPending', detail: 'browser', pendingSince: 1000, current: { process: 'chrome', host: 'bilibili.com' } },
    now: 7000,
  }).line).toBe('当前：Chrome · bilibili.com（偏离 6 秒）');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'offTargetPaused', detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' } },
    pausedReason: 'offTarget',
  }).line).toBe('已暂停计时 · 当前：Chrome · bilibili.com（偏离） · 回到预期应用或网站后自动继续');
  expect(buildRoundFocusView({ ...viewInput, privacy: true, pausedReason: 'offTarget' }).line)
    .toBe('已暂停计时 · 当前不在预期范围 · 回到预期后自动继续');
  expect(buildRoundFocusView({ ...viewInput, status: { state: 'neutral', current: { process: 'code' } } }).line)
    .toBe('当前窗口不参与判定 · 计时继续');
  expect(buildRoundFocusView({ ...viewInput, watcherReady: false, status: { state: 'unavailable' } }).line)
    .toBe('检测未就绪，按原方式计时');
  expect(buildRoundFocusView({ ...viewInput, pausedReason: 'device' }).line)
    .toBe('已暂停计时 · 锁屏或休眠 · 解锁并回到预期应用或网站后自动继续');
});

it('uses friendly app labels for code, chrome and msedge', () => {
  expect(buildRoundFocusView({ ...viewInput, status: { state: 'match', current: { process: 'code' } } }).line)
    .toBe('当前：VS Code ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'chrome', host: 'mooc.example' } },
  }).line).toBe('当前：Chrome · mooc.example ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'msedge', host: 'mooc.example' } },
  }).line).toBe('当前：Edge · mooc.example ✓');
});

it('hides process and host names in privacy mode without leaking details', () => {
  const match = buildRoundFocusView({
    ...viewInput,
    privacy: true,
    status: { state: 'match', current: { process: 'msedge', host: 'secret.example' } },
  });
  expect(match.line).toBe('当前已在预期内 ✓');
  expect(JSON.stringify(match)).not.toMatch(/msedge|Edge|secret\.example/i);

  const pending = buildRoundFocusView({
    ...viewInput,
    privacy: true,
    status: { state: 'offTargetPending', detail: 'browser', pendingSince: 1000, current: { process: 'chrome', host: 'bilibili.com' } },
    now: 7000,
  });
  expect(pending.line).toBe('当前不在预期内（偏离 6 秒）');
  expect(JSON.stringify(pending)).not.toMatch(/chrome|bilibili/i);

  const paused = buildRoundFocusView({
    ...viewInput,
    privacy: true,
    pausedReason: 'offTarget',
    status: { state: 'offTargetPaused', detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' } },
  });
  expect(paused.line).toBe('已暂停计时 · 当前不在预期范围 · 回到预期后自动继续');
  expect(JSON.stringify(paused)).not.toMatch(/chrome|bilibili/i);
});

it('handles inactive expectations and warnings with no live line', () => {
  const missing = resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] });
  expect(buildRoundFocusView({
    ...viewInput,
    expected: missing,
    status: { state: 'offTargetPaused', detail: 'app', current: { process: 'steam' } },
    pausedReason: 'offTarget',
  })).toEqual({
    active: false,
    summary: '',
    warning: '预期应用组已不存在，本轮不校验',
    live: false,
  });

  const tooLarge = resolveExpectation([{ expectedDomains: Array.from({ length: 65 }, (_, i) => `site${i}.example`) }], null);
  expect(buildRoundFocusView({ ...viewInput, expected: tooLarge })).toEqual({
    active: false,
    summary: '',
    warning: '预期范围过大，本轮不校验',
    live: false,
  });

  expect(buildRoundFocusView({ ...viewInput, expected: null, status: { state: 'match', current: { process: 'code' } } }))
    .toEqual({ active: false, summary: '', live: false });

  const partial = resolveExpectation(
    [{ expectedAppGroupId: 'gone' }, { expectedDomains: ['mooc.example'] }],
    { appGroups: [] },
  );
  expect(buildRoundFocusView({
    ...viewInput,
    expected: partial,
    status: { state: 'match', current: { process: 'chrome', host: 'mooc.example' } },
  })).toEqual({
    active: true,
    summary: 'mooc.example',
    warning: '预期应用组已不存在，仅按预期网站校验',
    line: '当前：Chrome · mooc.example ✓',
    live: true,
  });

  const partialUnion = resolveExpectation(
    [{ expectedAppGroupId: 'gone' }, { expectedAppGroupId: 'study' }, { expectedDomains: ['mooc.example'] }],
    { appGroups: [study] },
  );
  expect(buildRoundFocusView({
    ...viewInput,
    expected: partialUnion,
    status: { state: 'match', current: { process: 'code' } },
  })).toEqual({
    active: true,
    summary: '学习工具 · mooc.example',
    warning: '预期应用组已不存在，仅按其余预期应用与网站校验',
    line: '当前：VS Code ✓',
    live: true,
  });
});

it('shows the unified device pause copy with and without an active expectation', () => {
  const active = buildRoundFocusView({ ...viewInput, pausedReason: 'device' });
  expect(active).toMatchObject({
    active: true,
    summary: '学习工具 · mooc.example',
    line: '已暂停计时 · 锁屏或休眠 · 解锁并回到预期应用或网站后自动继续',
    paused: 'device',
    live: true,
  });

  expect(buildRoundFocusView({ ...viewInput, expected: null, pausedReason: 'device' })).toEqual({
    active: false,
    summary: '',
    line: '已暂停计时 · 锁屏或休眠 · 解锁后自动继续',
    paused: 'device',
    live: true,
  });

  const missing = resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] });
  expect(buildRoundFocusView({ ...viewInput, expected: missing, pausedReason: 'device' })).toEqual({
    active: false,
    summary: '',
    warning: '预期应用组已不存在，本轮不校验',
    line: '已暂停计时 · 锁屏或休眠 · 解锁后自动继续',
    paused: 'device',
    live: true,
  });
});

it('shows the unavailable line for watcher loss and unavailable state', () => {
  expect(buildRoundFocusView({
    ...viewInput,
    watcherReady: true,
    status: { state: 'unavailable' },
  }).line).toBe('检测未就绪，按原方式计时');
  expect(buildRoundFocusView({
    ...viewInput,
    watcherReady: false,
    status: { state: 'match', current: { process: 'code' } },
  }).line).toBe('检测未就绪，按原方式计时');
});

it('hides the live line when the timer is inactive but keeps summary and warning', () => {
  expect(buildRoundFocusView({
    ...viewInput,
    timerActive: false,
    status: { state: 'match', current: { process: 'code' } },
  })).toEqual({ active: true, summary: '学习工具 · mooc.example', live: false });

  const missing = resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] });
  expect(buildRoundFocusView({ ...viewInput, timerActive: false, expected: missing, pausedReason: 'offTarget' }))
    .toEqual({ active: false, summary: '', warning: '预期应用组已不存在，本轮不校验', live: false });

  expect(buildRoundFocusView({ ...viewInput, timerActive: false, pausedReason: 'device' }))
    .toEqual({ active: true, summary: '学习工具 · mooc.example', live: false });
});

it('formats pending seconds at zero and six seconds with floor and clamping', () => {
  const pendingAt = (now: number, pendingSince: number | undefined) => buildRoundFocusView({
    ...viewInput,
    status: { state: 'offTargetPending', detail: 'browser', pendingSince, current: { process: 'chrome', host: 'bilibili.com' } },
    now,
  }).line;

  expect(pendingAt(1000, 1000)).toBe('当前：Chrome · bilibili.com（偏离 0 秒）');
  expect(pendingAt(500, 1000)).toBe('当前：Chrome · bilibili.com（偏离 0 秒）');
  expect(pendingAt(6999, 1000)).toBe('当前：Chrome · bilibili.com（偏离 5 秒）');
  expect(pendingAt(7000, 1000)).toBe('当前：Chrome · bilibili.com（偏离 6 秒）');
  expect(pendingAt(7000, undefined)).toBe('当前：Chrome · bilibili.com（偏离 0 秒）');
});

it('falls back to safe labels for unknown processes, hosts and missing process', () => {
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'MysteryApp.EXE' } },
  }).line).toBe('当前：mysteryapp ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'chrome', host: 'https://WWW.Docs.Example/a' } },
  }).line).toBe('当前：Chrome · www.docs.example ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'chrome', host: 'internal-host' } },
  }).line).toBe('当前：Chrome · internal-host ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { host: 'bilibili.com' } },
  }).line).toBe('当前：bilibili.com ✓');
  expect(buildRoundFocusView({
    ...viewInput,
    status: { state: 'match', current: { process: 'code', host: 'bilibili.com' } },
  }).line).toBe('当前：VS Code ✓');
});

it('keeps no live line before focus state is registered', () => {
  expect(buildRoundFocusView({ ...viewInput, status: { state: 'inactive' } }))
    .toEqual({ active: true, summary: '学习工具 · mooc.example', live: false });
});

it('accepts task-shaped expectation input in describeGoalExpectation', () => {
  const task: Pick<FocusTask, 'expectedAppGroupId' | 'expectedDomains'> = {
    expectedAppGroupId: 'study',
    expectedDomains: ['docs.example', 'mooc.example'],
  };
  expect(describeGoalExpectation(task, [group('study', '学习工具', ['code'])])).toEqual({
    summary: '学习工具 · docs.example · mooc.example',
    missingGroup: false,
  });
});

it('projects presence events and snapshots into FocusUiStatus without sharing current', () => {
  const current = { process: 'chrome', host: 'mooc.example' };
  const event = {
    kind: 'state' as const,
    at: 1000,
    token: 1,
    systemPaused: false,
    state: 'offTargetPending' as const,
    detail: 'browser' as const,
    pendingSince: 900,
    current,
  };
  const fromEvent = focusStatusFromPresence(event);
  expect(fromEvent).toEqual({
    state: 'offTargetPending',
    detail: 'browser',
    pendingSince: 900,
    current: { process: 'chrome', host: 'mooc.example' },
  });
  expect(fromEvent.current).not.toBe(current);

  expect(focusStatusFromPresence({ state: 'match' })).toEqual({ state: 'match' });
  expect(focusStatusFromPresence({ systemPaused: true })).toEqual({ state: 'devicePaused' });
  expect(focusStatusFromPresence({})).toEqual({ state: 'inactive' });
  expect(focusStatusFromPresence({
    state: 'offTargetPaused',
    detail: 'browser',
    systemPaused: false,
  })).toEqual({ state: 'offTargetPaused', detail: 'browser' });
  expect(focusStatusFromPresence({
    state: 'offTargetPaused',
    pendingSince: Number.NaN,
  })).toEqual({ state: 'offTargetPaused' });
});
